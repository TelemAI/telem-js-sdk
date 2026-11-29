// monitors: a query that Telem runs on a schedule, with an agent that keeps what
// matches. Python twin: telem/resources/monitors.py.
//
// A create has the agent unless `agent` is `false`, and a monitor with the agent must
// end, so its create needs a `ttl`: one without it is refused before anything is sent.
//
// The agent reads (`agent`, `changes`, `iterateChanges`) are GETs on
// `/v1/monitors/{id}/agent`, and the read across monitors (`changesAcross`,
// `iterateChangesAcross`) is `GET /v1/monitors/changes`. They change nothing, so they
// retry like any other GET.
// Like every other response here they are mapped to camelCase with the router's own
// object kept in `raw`; `before` and `after` of a change are the exception, passed
// through as the router sent them.
//
// `poll` is deprecated, and warns once per process. A poll answers with the search
// response shape, read by the search parser. It echoes no `normalized_schema_version`,
// so the search version gate does not run.
//
// A monitor created with `inputs` watches a list of companies: `onboarding` and
// `applyOnboarding`, `expansions` with `confirmExpansion` and `revertExpansion`, and
// `dataMap` and `companies`. `feedback` labels a fact of any monitor with an agent. The reads retry like
// any GET; the writes queue a change, so they retry a 429 only.
//
// A query monitor's agent tracks objects, such as stories: `objects` lists them, and
// `updateObject` (a PATCH that sets the same values again when sent twice, so it retries
// like `update`) sets some of an object's values, kept over later runs.
//
// A create sends an `Idempotency-Key`, the same on every retry, so it retries a 429, a
// 409 `idempotency_in_progress`, a network failure and a timeout, for up to about 120 s
// with jittered waits: for 24 hours Telem answers the key with the first monitor.
// Under another API key it is a new create.
//
// `createMany` posts ten creates per `POST /v1/monitors:batch`, each with its key in the
// body as `idempotency_key`, retries each call as a create (and after a 502 or 504, which
// the edge answers a call that outlasted it), then re-sends only the
// monitors answered 429 (or 409 `idempotency_in_progress`).

import { CREATE_RETRY_BUDGET_MS, type ResolvedConfig } from "../config.ts"
import { TelemError, TimeoutError } from "../errors.ts"
import {
  asArray,
  asObject,
  idempotentWait,
  invalidRequest,
  isObject,
  optInt,
  optObject,
  request,
  type Payload,
} from "../http.ts"
import type {
  AgentDocument,
  AgentState,
  ApplyResult,
  ChangeRecord,
  ChangesPage,
  CompanyList,
  CompanyListRow,
  CompanySheet,
  DataMap,
  ExpansionRecord,
  ExpansionsPage,
  FeedbackResult,
  Monitor,
  MonitorBatchResult,
  MonitorChangesAcrossOptions,
  MonitorChangesAcrossScope,
  MonitorChangesOptions,
  MonitorCompaniesOptions,
  MonitorCreateCommonOptions,
  MonitorInputs,
  MonitorListOptions,
  MonitorObject,
  MonitorObjectList,
  MonitorObjectsOptions,
  MonitorPage,
  MonitorSchema,
  MonitorsChangesPage,
  MonitorsResource,
  OnboardingCandidate,
  OnboardingCompany,
  OnboardingExample,
  OnboardingSheet,
} from "../types.ts"
import { buildSearchResponse, searchBlock } from "./search.ts"

/** Why a create with the agent and no `ttl` is refused before anything is sent. */
const NEEDS_TTL =
  'A monitor with an agent must end: pass ttl, such as ttl: "30d" (at most 30 days), ' +
  "or agent: false for a monitor without an agent."

/** The same, for a create with `inputs`. The router refuses `inputs` with `agent: false`
 *  (400); the SDK does not check that before it sends. */
const NEEDS_TTL_INPUTS = 'A monitor with inputs must end: pass ttl, such as ttl: "30d" (at most 365 days).'

/** Why a `schema` is refused before anything is sent, as the router would refuse it. */
const SCHEMA_NEEDS_AGENT = "schema needs the agent: leave agent on, or leave schema out."
const SCHEMA_WITH_INPUTS = "schema is for a query monitor; a monitor with inputs sets its fields in inputs.schema."
const STRICT_WITH_INPUTS = "presetStrict is for a query monitor; a monitor with inputs takes none."
const STRICT_NEEDS_AGENT = "presetStrict needs the agent: leave agent on, or leave presetStrict out."
const STRICT_NEEDS_PRESET = "presetStrict needs a preset: send preset, or leave presetStrict out."

/** What a create can be given at run time. The types ask for `ttl` with the agent, but a
 *  JavaScript caller can send anything, `null` included, or no options at all. */
type CreateInput = MonitorCreateCommonOptions & {
  ttl?: string | null
  agent?: boolean | null
  inputs?: MonitorInputs | null
  preset?: string | null
  schema?: MonitorSchema | null
  presetStrict?: boolean | null
  tags?: string[] | null
  fetchNewResults?: boolean | { on: boolean; capPerRun?: number } | null
}

const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/

const POLL_DEPRECATED =
  "@telemai/sdk: monitors.poll() is deprecated: read what the monitor agent finds with " +
  "monitors.iterateChanges() or monitors.changes()."

/** Whether this process has been told that `poll` is deprecated: it is told once. */
let pollWarned = false

function warnPollDeprecated(): void {
  if (pollWarned) return
  pollWarned = true
  console.warn(POLL_DEPRECATED)
}

/** Tests only: forget that this process was told `poll` is deprecated. The package
 *  does not export it. */
export function resetPollWarning(): void {
  pollWarned = false
}

function agentStateFrom(data: Payload): AgentState {
  return {
    engine: String(data.engine ?? ""),
    status: String(data.status ?? ""),
    needsAttention: data.needs_attention === true,
    planVersion: typeof data.plan_version === "number" ? data.plan_version : null,
    nextRunAt: typeof data.next_run_at === "string" ? data.next_run_at : null,
    watermark: finite(data.watermark),
    // No compile job yet is null, not an object of empty strings.
    compile: isObject(data.compile)
      ? {
          jobId: String(data.compile.job_id ?? ""),
          status: String(data.compile.status ?? ""),
          error: typeof data.compile.error === "string" ? data.compile.error : null,
        }
      : null,
  }
}

const INSPECT = Symbol.for("nodejs.util.inspect.custom")

/** `console.log` and `util.inspect` show `target` without `key`; the field and
 *  `JSON.stringify` keep it. */
function hideFromInspect<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, INSPECT, {
    value(this: Record<string, unknown>) {
      const { [key]: _hidden, ...shown } = this
      return shown
    },
    configurable: true,
  })
  return target
}

function monitorFrom(body: unknown): Monitor {
  const data = hideFromInspect(asObject(body), "webhook_secret")
  const monitor: Monitor = {
    id: String(data.id ?? ""),
    query: data.query ?? "",
    frequency: data.frequency ?? "",
    status: String(data.status ?? ""),
    sessionId: String(data.session_id ?? ""),
    createdAt: data.created_at ?? "",
    lastPolledAt: data.last_polled_at ?? null,
    expiresAt: data.expires_at ?? null,
    webhookUrl: data.webhook_url ?? null,
    webhookSecret: data.webhook_secret ?? null,
    agentNote: typeof data.agent_note === "string" ? data.agent_note : null,
    tags: asArray(data.tags).map(String),
    raw: data,
  }
  // `null` is a monitor without an agent. A router that sends no `agent_state` at all
  // (one from before the agent reads) leaves it undefined: that is not "no agent".
  if (data.agent_state !== undefined) {
    monitor.agentState = isObject(data.agent_state) ? agentStateFrom(data.agent_state) : null
  }
  return hideFromInspect(monitor, "webhookSecret")
}

/** Only the fields the document has: the SDK says nothing the router did not. */
function agentDocumentFrom(body: unknown): AgentDocument {
  const data = asObject(body)
  const document: AgentDocument = { raw: data }
  if (typeof data.status === "string") document.status = data.status
  if (typeof data.query === "string") document.query = data.query
  if (typeof data.frequency === "string") document.frequency = data.frequency
  if (typeof data.spec_version === "number") document.specVersion = data.spec_version
  if (data.budget !== undefined) document.budget = isObject(data.budget) ? data.budget : null
  if (typeof data.spend_usd === "number") document.spendUsd = data.spend_usd
  const held = isObject(data.spec) ? data.spec.fetch_new_results : undefined
  if (isObject(held) && typeof held.on === "boolean" && Number.isInteger(held.cap_per_run)) {
    document.fetchNewResults = { on: held.on, capPerRun: held.cap_per_run as number }
  }
  const strict = isObject(data.spec) ? data.spec.preset_strict : undefined
  if (typeof strict === "boolean") document.presetStrict = strict
  return document
}

/** A stream position off the wire: a whole number from 0, or a string of digits. Anything
 *  else, missing included, throws `invalid_response`: read as 0 it would re-read or end
 *  the stream. */
function position(value: unknown, field: string): number {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN
  if (Number.isSafeInteger(n) && n >= 0) return n
  const sent = value === undefined ? "missing" : (JSON.stringify(value) ?? String(value))
  const shown = sent.length > 40 ? `${sent.slice(0, 40)}…` : sent
  throw new TelemError(`${field} is not a stream position: ${shown}`, { code: "invalid_response", details: value })
}

function changeRecordFrom(entry: Payload): ChangeRecord {
  const subject = asObject(entry.subject)
  return {
    seq: position(entry.seq, "change seq"),
    type: String(entry.type ?? ""),
    kind: String(entry.kind ?? ""),
    monitorId: String(entry.monitor_id ?? ""),
    subject: {
      entityId: typeof subject.entity_id === "string" ? subject.entity_id : null,
      name: typeof subject.name === "string" ? subject.name : null,
    },
    // The values depend on the kind (an object, a status string, nothing): as sent.
    before: entry.before ?? null,
    after: entry.after ?? null,
    factIds: asArray(entry.fact_ids).map(String),
    at: String(entry.at ?? ""),
    raw: entry,
  }
}

function changesPageFrom(body: unknown): ChangesPage {
  const data = asObject(body)
  return {
    changes: asArray(data.changes).filter(isObject).map(changeRecordFrom),
    nextCursor: position(data.next_cursor, "changes page next_cursor"),
    watermark: position(data.watermark, "changes page watermark"),
  }
}

function monitorsChangesPageFrom(body: unknown): MonitorsChangesPage {
  const data = asObject(body)
  return {
    changes: asArray(data.changes).filter(isObject).map(changeRecordFrom),
    nextCursor: typeof data.next_cursor === "string" ? data.next_cursor : "",
    more: data.more === true,
    monitors: asArray(data.monitors).map(String),
    pending: asArray(data.pending).map(String),
    skipped: asArray(data.skipped).map(String),
  }
}

const stringOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null)

/** A count the router may send as the list it counts. */
const countOf = (value: unknown): number =>
  Array.isArray(value) ? value.length : typeof value === "number" ? value : 0

/** What the caller set, without `signal`: a field left `undefined` or `null` is not sent. */
function setFields(fields: Payload): Payload {
  return Object.fromEntries(Object.entries(fields).filter(([key, value]) => key !== "signal" && value != null))
}

function exampleFrom(data: unknown): OnboardingExample | null {
  if (!isObject(data)) return null
  return { name: stringOrNull(data.name), quote: stringOrNull(data.quote), url: stringOrNull(data.url) }
}

function candidateFrom(entry: Payload): OnboardingCandidate {
  return {
    id: String(entry.id ?? ""),
    what: stringOrNull(entry.what),
    label: String(entry.label ?? ""),
    mappedTo: stringOrNull(entry.mapped_to),
    isNew: entry.is_new === true,
    count: countOf(entry.count),
    origins: countOf(entry.origins),
    example: exampleFrom(entry.example),
    raw: entry,
  }
}

function companySheetFrom(data: Payload): CompanySheet {
  return {
    companyId: stringOrNull(data.company_id),
    pages: countOf(data.pages),
    candidates: asArray(data.candidates).filter(isObject).map(candidateFrom),
    note: stringOrNull(data.note),
    raw: data,
  }
}

function onboardingCompanyFrom(entry: Payload): OnboardingCompany {
  return {
    companyId: String(entry.company_id ?? ""),
    status: String(entry.status ?? ""),
    runId: stringOrNull(entry.run_id),
    sheet: isObject(entry.sheet) ? companySheetFrom(entry.sheet) : null,
    marks: isObject(entry.marks) ? entry.marks : null,
    at: stringOrNull(entry.at),
    appliedAt: stringOrNull(entry.applied_at),
    raw: entry,
  }
}

function onboardingSheetFrom(body: unknown): OnboardingSheet {
  const data = asObject(body)
  return {
    monitorId: stringOrNull(data.monitor_id),
    companies: asArray(data.companies).filter(isObject).map(onboardingCompanyFrom),
    raw: data,
  }
}

function applyResultFrom(body: unknown): ApplyResult {
  const data = asObject(body)
  return { jobId: String(data.job_id ?? ""), raw: data }
}

function expansionFrom(entry: Payload): ExpansionRecord {
  return {
    id: String(entry.id ?? ""),
    kind: String(entry.kind ?? ""),
    target: String(entry.target ?? ""),
    status: String(entry.status ?? ""),
    reason: asObject(entry.reason),
    delta: asObject(entry.delta),
    counts: asObject(entry.counts),
    note: stringOrNull(entry.note),
    runId: stringOrNull(entry.run_id),
    createdAt: stringOrNull(entry.created_at),
    updatedAt: stringOrNull(entry.updated_at),
    raw: entry,
  }
}

function expansionsPageFrom(body: unknown): ExpansionsPage {
  const data = asObject(body)
  return {
    expansions: asArray(data.expansions).filter(isObject).map(expansionFrom),
    nextCursor: stringOrNull(data.next_cursor),
  }
}

function feedbackResultFrom(body: unknown): FeedbackResult {
  const data = asObject(body)
  return { status: String(data.status ?? ""), jobId: stringOrNull(data.job_id), raw: data }
}

function dataMapFrom(body: unknown): DataMap {
  const data = asObject(body)
  return {
    // A kind named bare, as a monitor created without inputs may have it.
    kinds: asArray(data.kinds)
      .map((kind) => (typeof kind === "string" ? { kind } : kind))
      .filter(isObject),
    categories: asArray(data.categories).filter(isObject),
    inducedCategories: asArray(data.induced_categories).filter(isObject),
    people: asObject(data.people),
    note: stringOrNull(data.note),
    raw: data,
  }
}

/** A number off untrusted JSON: a finite number as sent, a numeric string read as one,
 *  and 0 (the field's default, as the Python SDK has it) for anything else, never NaN. */
function finite(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN
  return Number.isFinite(n) ? n : 0
}

function companyFrom(entry: Payload): CompanyListRow {
  return {
    companyId: String(entry.company_id ?? ""),
    name: String(entry.name ?? ""),
    domain: String(entry.domain ?? ""),
    priority: entry.priority === true,
    aliases: asArray(entry.aliases).map(String),
    ticker: String(entry.ticker ?? ""),
    xHandle: String(entry.x_handle ?? ""),
    newsroomUrl: String(entry.newsroom_url ?? ""),
    teamPage: String(entry.team_page ?? ""),
    tier: String(entry.tier ?? ""),
    rank: finite(entry.rank),
    raw: entry,
  }
}

function companyListFrom(body: unknown): CompanyList {
  const data = asObject(body)
  return {
    total: finite(data.total),
    priorityCount: finite(data.priority_count),
    offset: finite(data.offset),
    limit: finite(data.limit),
    nextOffset: typeof data.next_offset === "number" ? data.next_offset : null,
    companies: asArray(data.companies).filter(isObject).map(companyFrom),
    raw: data,
  }
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function monitorObjectFrom(entry: Payload): MonitorObject {
  return {
    identityKey: String(entry.identity_key ?? ""),
    name: String(entry.name ?? ""),
    kind: String(entry.kind ?? ""),
    status: String(entry.status ?? ""),
    firstSeenTick: finite(entry.first_seen_tick),
    lastSeenTick: nullableNumber(entry.last_seen_tick),
    qualifiedSinceTick: nullableNumber(entry.qualified_since_tick),
    observed: entry.observed === true,
    attributes: optObject(entry.attributes) ?? {},
    criteria: optObject(entry.criteria) ?? {},
    discoveredVia: typeof entry.discovered_via === "string" ? entry.discovered_via : null,
    fetchedEver: entry.fetched_ever === true,
    urls: asArray(entry.urls).map(String),
    sources: finite(entry.sources),
    history: asArray(entry.history),
    evidence: asArray(entry.evidence),
    raw: entry,
  }
}

function monitorObjectListFrom(body: unknown): MonitorObjectList {
  const data = asObject(body)
  return {
    total: finite(data.total),
    objects: asArray(data.objects).filter(isObject).map(monitorObjectFrom),
    raw: data,
  }
}

function objectsQuery(options: MonitorObjectsOptions): string {
  const params = new URLSearchParams()
  if (options.status !== undefined) params.set("status", options.status)
  if (options.q !== undefined) params.set("q", options.q)
  if (options.limit !== undefined) params.set("limit", String(options.limit))
  if (options.offset !== undefined) params.set("offset", String(options.offset))
  const query = params.toString()
  return query ? `?${query}` : ""
}

function companiesQuery(options: MonitorCompaniesOptions): string {
  const params = new URLSearchParams()
  if (options.offset !== undefined) params.set("offset", String(options.offset))
  if (options.limit !== undefined) params.set("limit", String(options.limit))
  const query = params.toString()
  return query ? `?${query}` : ""
}

function listQuery(options: MonitorListOptions): string {
  const params = new URLSearchParams()
  if (options.limit !== undefined) params.set("limit", String(options.limit))
  if (options.cursor !== undefined) params.set("cursor", options.cursor)
  if (options.tag !== undefined) params.set("tag", options.tag)
  const query = params.toString()
  return query ? `?${query}` : ""
}

/** A `Date` goes out in UTC; a string goes out as given, and the router refuses a time
 *  without an offset. The string is told by its type: a `Date` made in another realm (a
 *  vm context, an iframe) is not `instanceof Date` here, and must not go out as text. */
function sinceParam(since: string | Date): string {
  if (typeof since === "string") return since
  if (Number.isNaN(since.getTime())) throw invalidRequest("since is not a valid date")
  return since.toISOString()
}

/** Only what the caller set is sent: `0` is a value, and the router has its own defaults.
 *  `URLSearchParams` encodes the "+" of an offset, which a router would read as a space. */
function changesQuery(options: MonitorChangesOptions): string {
  const params = new URLSearchParams()
  if (options.cursor !== undefined) params.set("cursor", String(options.cursor))
  return readQuery(params, options)
}

function readQuery(params: URLSearchParams, options: MonitorChangesOptions | MonitorChangesAcrossOptions): string {
  if (options.since !== undefined) params.set("since", sinceParam(options.since))
  if (options.kinds !== undefined) params.set("kinds", options.kinds.join(","))
  if (options.limit !== undefined) params.set("limit", String(options.limit))
  const query = params.toString()
  return query ? `?${query}` : ""
}

/** `tag` or `ids`, one of them, refused unsent otherwise. A JavaScript caller can send
 *  anything: an `ids` string goes out as given, not split into letters. */
function acrossQuery(scope: MonitorChangesAcrossScope, options: MonitorChangesAcrossOptions): string {
  const { tag, ids } = asObject(scope) as { tag?: unknown; ids?: unknown }
  if ((tag == null) === (ids == null)) throw invalidRequest("send tag or ids, one of them")
  const params = new URLSearchParams()
  if (tag != null) params.set("tag", String(tag))
  else {
    const named = typeof ids === "string" ? ids : asArray(ids).join(",")
    if (!named) throw invalidRequest("ids needs at least one monitor id")
    params.set("ids", named)
  }
  if (options.cursor !== undefined) params.set("cursor", options.cursor)
  return readQuery(params, options)
}

/** The wire body of one create and its `Idempotency-Key`, checked before anything is sent. */
function createBody(config: ResolvedConfig, query: unknown, options: unknown): { body: Payload; key: string } {
  const given = (options ?? {}) as CreateInput
  // A missing or null agent is the default: on.
  const agent = given.agent == null ? true : Boolean(given.agent)
  if (given.schema != null && !agent) throw invalidRequest(SCHEMA_NEEDS_AGENT)
  if (given.schema != null && given.inputs != null) throw invalidRequest(SCHEMA_WITH_INPUTS)
  const strict = given.presetStrict ?? false
  if (typeof strict !== "boolean") throw invalidRequest("presetStrict must be true or false")
  if (strict && given.inputs != null) throw invalidRequest(STRICT_WITH_INPUTS)
  if (strict && !agent) throw invalidRequest(STRICT_NEEDS_AGENT)
  if (strict && given.preset == null) throw invalidRequest(STRICT_NEEDS_PRESET)
  if (agent && !given.ttl) throw invalidRequest(given.inputs == null ? NEEDS_TTL : NEEDS_TTL_INPUTS)
  const key = given.idempotencyKey ?? globalThis.crypto.randomUUID()
  if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) {
    throw invalidRequest("idempotencyKey must be 1 to 255 visible ASCII characters")
  }
  const monitorOptions: Payload = {}
  if (given.frequency !== undefined) monitorOptions.frequency = given.frequency
  if (given.includeDomains !== undefined) {
    monitorOptions.include_domains = given.includeDomains
  }
  if (given.search !== undefined) monitorOptions.search = searchBlock({}, given.search)
  const body: Payload = { query, options: monitorOptions }
  if (given.metadata !== undefined) body.metadata = given.metadata
  if (given.webhookUrl !== undefined) body.webhook_url = given.webhookUrl
  if (given.ttl !== undefined) body.ttl = given.ttl
  // Sent as given: the router checks the companies and the schema.
  if (given.inputs != null) {
    body.inputs = given.inputs
    // Unpublished: the client's default vertical, on inputs that set none. A copy,
    // so the caller's object is never changed. Unset adds nothing.
    const vertical = config.defaults.vertical
    if (vertical !== undefined && !("vertical" in given.inputs)) {
      body.inputs = { ...given.inputs, vertical }
    }
  }
  body.agent = agent
  if (given.preset != null) body.preset = given.preset
  // Sent as given: the router checks the schema.
  if (given.schema != null) body.schema = given.schema
  if (strict) body.preset_strict = true
  if (given.tags != null) body.tags = given.tags
  if (given.fetchNewResults != null) body.fetch_new_results = fetchNewBody(given.fetchNewResults)
  return { body, key }
}

/** `true`/`false` at the default cap, else `{ on, cap_per_run }`. The router checks the values. */
function fetchNewBody(value: unknown): Payload {
  if (typeof value === "boolean") return { on: value }
  if (!isObject(value) || Object.keys(value).some((key) => key !== "on" && key !== "capPerRun")) {
    throw invalidRequest("fetchNewResults must be true, false or { on, capPerRun }")
  }
  return value.capPerRun === undefined ? { on: value.on } : { on: value.on, cap_per_run: value.capPerRun }
}

const MAY_EXIST = "The monitor may exist: list monitors before you create it again."
const MAY_EXIST_MANY = "The monitors may exist: list monitors before you create them again."

/** The router may have made the monitors before the client gave up. */
function mayExist(note: string): (error: unknown) => never {
  return (error) => {
    if (error instanceof TimeoutError) throw new TimeoutError(`${error.message}. ${note}`, error.cause)
    throw error
  }
}

/** The most monitors one `POST /v1/monitors:batch` takes. */
const BATCH_SIZE = 10
/** What the edge answers a call that outlasted it: the router may still have made them. */
const GATEWAY_TIMEOUTS = [502, 504] as const

/** The options a monitor of `createMany` takes: those of `create` and its `query`. */
const ITEM_FIELDS = new Set([
  "query",
  "frequency",
  "search",
  "includeDomains",
  "metadata",
  "webhookUrl",
  "tags",
  "idempotencyKey",
  "ttl",
  "agent",
  "inputs",
  "preset",
  "fetchNewResults",
  "schema",
  "presetStrict",
])

function invalidBatch(message: string): TelemError {
  return new TelemError(message, { code: "invalid_response" })
}

/** The results of one batch call by their place in the whole list, and the first malformed
 *  entry's error, if any. `sent` holds the place of each monitor sent; the answer's `index`
 *  is a position in it. */
function batchAnswer(
  data: unknown,
  sent: number[],
  keys: string[],
): { answer: Map<number, MonitorBatchResult>; problem: TelemError | null } {
  const answer = new Map<number, MonitorBatchResult>()
  const results = isObject(data) ? data.results : undefined
  const count = `the batch answer does not have one result for each of the ${sent.length} monitors sent`
  if (!Array.isArray(results)) return { answer, problem: invalidBatch(count) }
  // A wrong count still keeps each entry it can place.
  let problem: TelemError | null = results.length !== sent.length ? invalidBatch(count) : null
  for (const entry of results) {
    try {
      const [position, result] = batchEntry(entry, sent, keys, answer)
      answer.set(position, result)
    } catch (error) {
      if (!(error instanceof TelemError)) throw error
      problem ??= error
    }
  }
  return { answer, problem }
}

function batchEntry(
  entry: unknown,
  sent: number[],
  keys: string[],
  answer: Map<number, MonitorBatchResult>,
): [number, MonitorBatchResult] {
  const index = isObject(entry) ? entry.index : undefined
  if (!isObject(entry) || !Number.isInteger(index) || index < 0 || index >= sent.length) {
    throw invalidBatch("a batch result has no valid index")
  }
  if (!Number.isInteger(entry.status)) throw invalidBatch(`batch result ${index} has no status`)
  const position = sent[index]
  if (answer.has(position)) throw invalidBatch(`two batch results have index ${index}`)
  return [
    position,
    {
      index: position,
      status: entry.status,
      monitor: isObject(entry.monitor) ? monitorFrom(entry.monitor) : null,
      replayed: entry.replayed === true,
      error: optObject(entry.error),
      retryAfter: optInt(entry.retry_after),
      idempotencyKey: keys[position],
      raw: entry,
    },
  ]
}

/** Whether this monitor has no final answer: none yet, a 429, or a 409
 *  `idempotency_in_progress` (its first create is still running). */
function comesBack(result: MonitorBatchResult | undefined): boolean {
  if (result === undefined || result.status === 429) return true
  return result.status === 409 && isObject(result.error) && result.error.code === "idempotency_in_progress"
}

/** `error` as `createMany` throws it once a call was sent: monitors may exist, so it says
 *  so, with the results so far and every key. */
function failed(error: TelemError, results: (MonitorBatchResult | undefined)[], keys: string[]): TelemError {
  const message = withNote(error.message)
  const { status, code, details, retryAfter } = error
  const thrown =
    error instanceof TimeoutError
      ? new TimeoutError(message, error.cause)
      : new TelemError(message, { status, code, details, retryAfter, cause: error })
  return attach(thrown, results, keys)
}

/** The caller's abort after a call was sent, with the results so far and every key. */
function aborted(reason: unknown, results: (MonitorBatchResult | undefined)[], keys: string[]): TelemError {
  const thrown = new TelemError(withNote("monitors.createMany() was aborted"), { code: "aborted", cause: reason })
  return attach(thrown, results, keys)
}

function withNote(message: string): string {
  return `${message}${message.endsWith(".") ? "" : "."} ${MAY_EXIST_MANY}`
}

/** Not enumerable, so serialising the error does not write a `webhookSecret`. */
function attach(thrown: TelemError, results: (MonitorBatchResult | undefined)[], keys: string[]): TelemError {
  const answered = results.filter((result): result is MonitorBatchResult => result !== undefined)
  Object.defineProperty(thrown, "results", { value: answered, writable: true, configurable: true })
  Object.defineProperty(thrown, "idempotencyKeys", { value: [...keys], writable: true, configurable: true })
  return thrown
}

/** A wait that the caller's abort cuts short. */
async function pause(config: ResolvedConfig, ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return config.sleep(ms)
  if (signal.aborted) throw signal.reason ?? new Error("aborted")
  let onAbort = (): void => {}
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("aborted"))
    signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    await Promise.race([config.sleep(ms), aborted])
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

/** Bind the monitors resource to one client's configuration. */
export function createMonitors(config: ResolvedConfig): MonitorsResource {
  // Encoded, and all-dots ids refused, for the same reason as the sessions path.
  const path = (monitorId: string, suffix = "") => {
    if (!monitorId || /^\.+$/.test(monitorId)) throw invalidRequest("a monitor id is required")
    return `/v1/monitors/${encodeURIComponent(monitorId)}${suffix}`
  }

  /** One page of your monitors, newest first, and the cursor of the next page. */
  const listPage = async (options: MonitorListOptions = {}): Promise<MonitorPage> => {
    const route = `/v1/monitors${listQuery(options)}`
    const data = asObject(await request(config, "GET", route, undefined, options.signal))
    const nextCursor = typeof data.next_cursor === "string" ? data.next_cursor : null
    return { monitors: asArray(data.monitors).map(monitorFrom), nextCursor }
  }

  /** One page of the agent's changes: the records after the cursor, up to the watermark. */
  const changes = async (monitorId: string, options: MonitorChangesOptions = {}): Promise<ChangesPage> => {
    const route = `${path(monitorId, "/agent/changes")}${changesQuery(options)}`
    return changesPageFrom(await request(config, "GET", route, undefined, options.signal))
  }

  /** One page of the changes of up to 100 monitors, by `tag` or by `ids`. */
  const changesAcross = async (
    scope: MonitorChangesAcrossScope,
    options: MonitorChangesAcrossOptions = {},
  ): Promise<MonitorsChangesPage> => {
    const route = `/v1/monitors/changes${acrossQuery(scope, options)}`
    return monitorsChangesPageFrom(await request(config, "GET", route, undefined, options.signal))
  }

  /** `…/agent/expansions/{id}:confirm` or `:revert`, the id one encoded path segment. */
  const expansionPath = (monitorId: string, expansionId: string, action: "confirm" | "revert") => {
    if (!expansionId || /^\.+$/.test(expansionId)) throw invalidRequest("an expansion id is required")
    return path(monitorId, `/agent/expansions/${encodeURIComponent(expansionId)}:${action}`)
  }

  /** A write that queues a change: only a 429 is sent again. */
  const write = async (route: string, body: Payload, signal?: AbortSignal): Promise<unknown> =>
    request(config, "POST", route, body, signal, "rate_limit")

  return {
    /** Create a monitor. Telem runs `query` on the schedule, and its agent keeps what matches. */
    async create(query, options) {
      const { body, key } = createBody(config, query, options)
      const extra = {
        headers: { "Idempotency-Key": key },
        maxRetries: config.createMaxRetries,
        budgetMs: CREATE_RETRY_BUDGET_MS,
      }
      const data = await request(config, "POST", "/v1/monitors", body, options?.signal, "idempotent", extra).catch(
        mayExist(MAY_EXIST),
      )
      return monitorFrom(data)
    },

    /** Create many monitors, ten per call, one call after another. */
    async createMany(items, options = {}) {
      if (!Array.isArray(items)) throw invalidRequest("createMany takes an array of monitors")
      const given = new Map<string, number>()
      const bodies = items.map((item: unknown, index) => {
        try {
          if (!isObject(item)) throw invalidRequest("a monitor must be an object of create's options")
          const unknown = Object.keys(item).find((key) => !ITEM_FIELDS.has(key))
          if (unknown !== undefined) throw invalidRequest(`unknown option ${JSON.stringify(unknown)}`)
          if (item.query == null) throw invalidRequest("query is required")
          const { body, key } = createBody(config, item.query, item)
          try {
            JSON.stringify(body)
          } catch (cause) {
            throw invalidRequest(`not JSON: ${(cause as Error)?.message ?? String(cause)}`)
          }
          return { ...body, idempotency_key: key }
        } catch (error) {
          if (error instanceof TelemError) throw invalidRequest(`monitor ${index}: ${error.message}`)
          throw error
        }
      })
      items.forEach((item, index) => {
        if (item.idempotencyKey == null) return
        const first = given.get(item.idempotencyKey) ?? index
        given.set(item.idempotencyKey, first)
        if (first !== index) throw invalidRequest(`monitors ${first} and ${index} have the same idempotencyKey`)
      })
      const keys = bodies.map((body) => body.idempotency_key as string)
      const results: (MonitorBatchResult | undefined)[] = Array(bodies.length).fill(undefined)
      let sent = false
      // After a call was sent, every failure carries the answers so far and every key.
      const fail = (error: unknown): unknown => {
        if (!sent) return error
        if (!(error instanceof TelemError)) {
          if (!options.signal?.aborted) return error
          return aborted(error, results, keys)
        }
        return failed(error, results, keys)
      }
      for (let offset = 0; offset < bodies.length; offset += BATCH_SIZE) {
        let pending = keys.slice(offset, offset + BATCH_SIZE).map((_, i) => offset + i)
        const started = Date.now()
        for (let attempt = 0; ; attempt++) {
          const extra = {
            maxRetries: config.createMaxRetries,
            budgetMs: CREATE_RETRY_BUDGET_MS - (Date.now() - started),
            lostReplyStatuses: GATEWAY_TIMEOUTS,
          }
          const body = { monitors: pending.map((i) => bodies[i]) }
          let data: unknown
          try {
            sent ||= !options.signal?.aborted
            data = await request(config, "POST", "/v1/monitors:batch", body, options.signal, "idempotent", extra)
          } catch (error) {
            throw fail(error)
          }
          const { answer, problem } = batchAnswer(data, pending, keys)
          for (const [position, result] of answer) results[position] = result
          if (problem) throw fail(problem)
          pending = pending.filter((i) => comesBack(results[i]))
          if (!pending.length || attempt >= config.createMaxRetries) break
          const known = pending.map((i) => results[i]!.retryAfter).filter((n): n is number => n !== null && n >= 0)
          const wait = idempotentWait(known.length ? Math.max(...known) : null, attempt)
          if (Date.now() - started + wait > CREATE_RETRY_BUDGET_MS) break
          try {
            await pause(config, wait, options.signal)
          } catch (error) {
            throw fail(error)
          }
        }
      }
      return results as MonitorBatchResult[]
    },

    /** List your monitors, newest first. `listPage` also gives the next cursor. */
    async list(options = {}) {
      return (await listPage(options)).monitors
    },

    listPage,

    /** Get one monitor. */
    async get(monitorId, options = {}) {
      return monitorFrom(await request(config, "GET", path(monitorId), undefined, options.signal))
    },

    /** Pause, resume, renew or change a monitor. Only the fields given are sent. */
    async update(monitorId, options) {
      const body: Payload = {}
      if (options.status !== undefined) body.status = options.status
      if (options.frequency !== undefined) body.frequency = options.frequency
      if (options.ttl !== undefined) body.ttl = options.ttl
      // "" removes the webhook, as `null` does and as in the Python SDK.
      if (options.webhookUrl !== undefined) body.webhook_url = options.webhookUrl || null
      // `[]` clears the tags; a null would be refused, so it is not sent.
      if (options.tags != null) body.tags = options.tags
      const route = path(monitorId)
      return monitorFrom(await request(config, "PATCH", route, body, options.signal))
    },

    /** Get the monitor's own results that are new since the last poll. Deprecated: it
     *  warns once per process. */
    async poll(monitorId, options = {}) {
      warnPollDeprecated()
      const body: Payload = {}
      if (options.session !== undefined) body.session_id = options.session
      if (options.metadata !== undefined) body.metadata = options.metadata
      const route = path(monitorId, "/poll")
      // A poll moves the monitor past the results it returns, so a retry after a lost
      // reply would return nothing new. Only a 429 is safe: no provider was read then.
      const data = await request(config, "POST", route, body, options.signal, "rate_limit")
      return buildSearchResponse(data)
    },

    /** Delete a monitor. A repeat deletes what a failed delete left. */
    async delete(monitorId, options = {}) {
      await request(config, "DELETE", path(monitorId), undefined, options.signal)
    },

    /** Read the monitor agent's document. A monitor without an agent answers 404. */
    async agent(monitorId, options = {}) {
      const route = path(monitorId, "/agent")
      return agentDocumentFrom(await request(config, "GET", route, undefined, options.signal))
    },

    /** One page of the agent's changes. Keep `nextCursor` and pass it back as `cursor`. */
    changes,

    /** Every change after `cursor`, page by page, until you are caught up. */
    async *iterateChanges(monitorId, options = {}) {
      let cursor = options.cursor ?? 0
      for (;;) {
        const page = await changes(monitorId, { cursor, signal: options.signal })
        for (const change of page.changes) yield change
        // Caught up: the cursor reached the watermark. An empty page ends the walk too, and
        // so does a cursor that did not move: a router that stalls cannot hold this loop
        // on the same page for ever.
        if (!page.changes.length || page.nextCursor <= cursor || page.nextCursor >= page.watermark) return
        cursor = page.nextCursor
      }
    },

    /** One page of the changes of up to 100 monitors. Keep `nextCursor` and pass it back as `cursor`. */
    changesAcross,

    /** The changes of up to 100 monitors, page by page while `more` is true. `since` goes
     *  with the first page only; the scope, `kinds` and `limit` with every page. */
    async *iterateChangesAcross(scope, options = {}) {
      let { cursor, since } = options
      for (;;) {
        const page = await changesAcross(scope, { ...options, cursor, since })
        for (const change of page.changes) yield change
        // An empty page, or a cursor that did not move, ends the walk too: a router that
        // stalls cannot hold this loop on the same page for ever.
        if (!page.more || !page.changes.length || page.nextCursor === cursor) return
        cursor = page.nextCursor
        since = undefined
      }
    },

    /** Label one fact of the monitor; with `category`, file a refuted fact there. */
    async feedback(monitorId, options) {
      const body: Payload = { fact_id: options.factId, verdict: options.verdict }
      if (options.category != null) body.category = options.category
      return feedbackResultFrom(await write(path(monitorId, "/agent/feedback"), body, options.signal))
    },

    /** The onboarding sheet of each company of a monitor created with `inputs`. */
    async onboarding(monitorId, options = {}) {
      const route = path(monitorId, "/agent/onboarding")
      return onboardingSheetFrom(await request(config, "GET", route, undefined, options.signal))
    },

    /** Apply your review of one company's sheet: `companyId` goes as `company_id`. */
    async applyOnboarding(monitorId, marks) {
      const { companyId, ...rest } = marks
      const body = setFields({ company_id: companyId, ...rest })
      return applyResultFrom(await write(path(monitorId, "/agent/onboarding:apply"), body, marks.signal))
    },

    /** What the monitor proposes to add, or added; `status` filters. */
    async expansions(monitorId, options = {}) {
      const query = options.status !== undefined ? `?${new URLSearchParams({ status: options.status })}` : ""
      const route = `${path(monitorId, "/agent/expansions")}${query}`
      return expansionsPageFrom(await request(config, "GET", route, undefined, options.signal))
    },

    /** Use a proposed addition. */
    async confirmExpansion(monitorId, expansionId, fields = {}) {
      const route = expansionPath(monitorId, expansionId, "confirm")
      return applyResultFrom(await write(route, setFields(fields), fields.signal))
    },

    /** Remove an addition. */
    async revertExpansion(monitorId, expansionId, options = {}) {
      const route = expansionPath(monitorId, expansionId, "revert")
      return applyResultFrom(await write(route, {}, options.signal))
    },

    /** Every kind and category the monitor collects. */
    async dataMap(monitorId, options = {}) {
      const route = path(monitorId, "/agent/data-map")
      return dataMapFrom(await request(config, "GET", route, undefined, options.signal))
    },

    /** One page of the monitor's companies, in rank order. */
    async companies(monitorId, options = {}) {
      const route = `${path(monitorId, "/agent/companies")}${companiesQuery(options)}`
      return companyListFrom(await request(config, "GET", route, undefined, options.signal))
    },

    /** One page of the objects the agent tracks, qualified first. */
    async objects(monitorId, options = {}) {
      const route = `${path(monitorId, "/agent/objects")}${objectsQuery(options)}`
      return monitorObjectListFrom(await request(config, "GET", route, undefined, options.signal))
    },

    /** Set some of an object's values; `null` clears one. `attrs` goes as given. */
    async updateObject(monitorId, identityKey, attrs, options = {}) {
      if (!identityKey || /^\.+$/.test(identityKey)) throw invalidRequest("an identity key is required")
      const route = path(monitorId, `/agent/objects/${encodeURIComponent(identityKey)}`)
      const body: Payload = { attrs }
      if (options.sourceUrl !== undefined) body.source_url = options.sourceUrl
      return monitorObjectFrom(asObject(await request(config, "PATCH", route, body, options.signal)))
    },
  }
}

/**
 * Check a monitor webhook: the `Telem-Signature` header against the raw body.
 * True when any `v1` signature is correct and not older than `toleranceSeconds`.
 * A header can carry several: during a secret's rotation, one for each secret.
 * A header with no `t`, or more than one, is false.
 */
export async function verifyWebhook(
  body: string | Uint8Array,
  header: string,
  secret: string,
  toleranceSeconds = 300,
): Promise<boolean> {
  const parts = header
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.includes("="))
    .map((item) => [item.slice(0, item.indexOf("=")), item.slice(item.indexOf("=") + 1)])
  const timestamps = parts.filter(([name]) => name === "t").map(([, value]) => value)
  const signatures = parts.filter(([name, value]) => name === "v1" && /^[0-9a-f]{64}$/.test(value)).map(([, value]) => value)
  if (timestamps.length !== 1 || signatures.length === 0) return false
  const t = timestamps[0]
  if (!/^\d+$/.test(t) || Math.abs(Date.now() / 1000 - Number(t)) > toleranceSeconds) return false
  const encoder = new TextEncoder()
  const raw = typeof body === "string" ? encoder.encode(body) : body
  const signed = new Uint8Array([...encoder.encode(`${t}.`), ...raw])
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ])
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed))
  const expected = Array.from(mac, (byte) => byte.toString(16).padStart(2, "0")).join("")
  // One HMAC for the body, then a constant-time compare per signature.
  return signatures.some((signature) => sameText(signature, expected))
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
