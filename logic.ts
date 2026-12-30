// ---------------------------------------------------------------------------
// opencode-usage-report — PURE logic. No ctx, no bun:sqlite, no IO.
// (node:zlib is the only import: pure compression math, available in both the
// Node test runner and the Bun plugin runtime.)
//
// Everything that decides a number or a string in the report lives here and is
// unit-testable: the tree query SQL, row -> UsageReport assembly, markdown
// rendering, token formatting, and the best-effort cost estimation helpers
// (models.dev catalog decode + cross-provider model matching).
//
// Semantics (verified against OpenCode v2.7.0 storage):
//   - session_v2.tokens_* are cumulative aggregates that INCLUDE deleted
//     messages; per-message sums only see surviving rows. Aggregates are the
//     authoritative per-session totals; when the detail sum differs, the
//     report footnotes the delta as tokens from deleted messages.
//   - Only 'assistant' and 'compaction' messages carry data.tokens. Error
//     messages (finish='error') have no tokens field and are excluded by the
//     query's IS NOT NULL filter.
//   - The model can change mid-session: the per-model breakdown uses the
//     MESSAGE-level model (data.model), never the session-level one.
//   - Costs are USD per 1M tokens (models.dev convention). The local provider
//     may be absent from the catalog; model ids are matched across providers.
//     Cost is best-effort and must never fail the report.
// ---------------------------------------------------------------------------

// --- Wire types (fixed contract — the GUI panel codes against these) --------

export interface TokenTotals {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface SessionUsage {
  id: string
  parentID?: string
  title?: string
  agent?: string
  model?: ModelRef
  depth: number
  tokens: TokenTotals
  /** Best-effort USD estimate from per-message tokens; 0 when no pricing matched. */
  cost: number
  /** Number of token-bearing messages (assistant + compaction detail rows). */
  messageCount: number
  timeCreated: number
  timeUpdated: number
}

export interface ModelUsage {
  providerID: string
  modelID: string
  variant?: string
  sessions: number
  messages: number
  tokens: TokenTotals
}

export interface MessageUsage {
  sessionID: string
  messageID: string
  seq: number
  type: "assistant" | "compaction"
  agent?: string
  model: { providerID: string; id: string }
  tokens: TokenTotals
  timeCreated: number
}

// --- Internal analysis fields (NOT part of the RPC wire shape) --------------

export interface CostRate {
  providerID: string
  modelID: string
  variant?: string
  /** USD per 1M tokens. */
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface CostEstimate {
  /** Total estimated USD over the whole tree. */
  total: number
  /** True when at least one message model matched catalog pricing. */
  matched: boolean
  /** Distinct rates used, for the report's rate table. */
  rates: CostRate[]
  note: string
}

export interface UsageReport {
  root: SessionUsage
  /**
   * Depth-first level order (grouped by depth, then session time_created);
   * includes root at depth 0. Not strict pre-order — consumers (markdown
   * table, GUI panel) indent by depth, so rendering is correct either way.
   */
  tree: SessionUsage[]
  /** Sum of session_v2 aggregates over the tree (authoritative). */
  totals: TokenTotals
  perModel: ModelUsage[]
  /** Empty unless includeMessages was requested. */
  messages: MessageUsage[]
  generatedAt: number
  // --- internal analysis (stripped by toWireReport) ---
  /** Sum of per-message tokens over the tree (surviving messages only). */
  detailTotals: TokenTotals
  /** totals - detailTotals, per field. Nonzero => deleted messages. */
  delta: TokenTotals
  hasDelta: boolean
  costEstimate?: CostEstimate
  /** Providers seen in the tree that had no catalog pricing match. */
  unmatchedProviders: string[]
}

// --- Query rows -------------------------------------------------------------

/** One flat row of TREE_SQL: session columns repeated per token-bearing message. */
export interface QueryRow {
  depth: number
  id: string
  parent_id: string | null
  agent: string | null
  title: string | null
  tokens_input: number | null
  tokens_output: number | null
  tokens_reasoning: number | null
  tokens_cache_read: number | null
  tokens_cache_write: number | null
  session_time_created: number | null
  session_time_updated: number | null
  session_model_id: string | null
  session_provider_id: string | null
  session_variant: string | null
  message_id: string | null
  type: string | null
  seq: number | null
  message_time_created: number | null
  message_agent: string | null
  model_id: string | null
  provider_id: string | null
  variant: string | null
  tin: number | null
  tout: number | null
  treas: number | null
  tcr: number | null
  tcw: number | null
}

/**
 * Recursive tree walk from the root session (arbitrary depth) joined with
 * every token-bearing message. Sessions without token-bearing messages still
 * produce one row (LEFT JOIN -> NULL message columns). Ordered depth-first
 * level order (grouped by depth, then session time_created, then message
 * seq). Group rows by session in JS (buildReport).
 *
 * Hardening:
 *   - The recursive part is depth-capped (t.depth < MAX_TREE_DEPTH) so a
 *     corrupt cyclic parent_id graph (A -> B -> A) terminates instead of
 *     recursing forever. buildReport de-duplicates cyclic re-traversals.
 *   - json_valid() guards every json_extract: malformed session.model or
 *     session_message.data JSON yields NULL columns instead of aborting the
 *     whole query.
 *   - Only 'assistant'/'compaction' message rows join (other types never
 *     carry tokens; without the filter they would be relabeled 'assistant').
 */
export const MAX_TREE_DEPTH = 16

export const TREE_SQL = `
WITH RECURSIVE tree(id, depth) AS (
  SELECT id, 0 FROM session_v2 WHERE id = :root
  UNION ALL
  SELECT s.id, t.depth + 1
  FROM session_v2 s JOIN tree t ON s.parent_id = t.id
  WHERE t.depth < ${MAX_TREE_DEPTH}
)
SELECT
  t.depth AS depth,
  s.id AS id,
  s.parent_id AS parent_id,
  s.agent AS agent,
  s.title AS title,
  s.tokens_input AS tokens_input,
  s.tokens_output AS tokens_output,
  s.tokens_reasoning AS tokens_reasoning,
  s.tokens_cache_read AS tokens_cache_read,
  s.tokens_cache_write AS tokens_cache_write,
  s.time_created AS session_time_created,
  s.time_updated AS session_time_updated,
  CASE WHEN json_valid(s.model) THEN json_extract(s.model, '$.id') END AS session_model_id,
  CASE WHEN json_valid(s.model) THEN json_extract(s.model, '$.providerID') END AS session_provider_id,
  CASE WHEN json_valid(s.model) THEN json_extract(s.model, '$.variant') END AS session_variant,
  m.id AS message_id,
  m.type AS type,
  m.seq AS seq,
  m.time_created AS message_time_created,
  CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.agent') END AS message_agent,
  CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.model.id') END AS model_id,
  CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.model.providerID') END AS provider_id,
  CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.model.variant') END AS variant,
  CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.input') END AS tin,
  CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.output') END AS tout,
  CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.reasoning') END AS treas,
  CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.cache.read') END AS tcr,
  CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens.cache.write') END AS tcw
FROM tree t
JOIN session_v2 s ON s.id = t.id
LEFT JOIN session_message m
  ON m.session_id = s.id
 AND m.type IN ('assistant', 'compaction')
 AND CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.tokens') END IS NOT NULL
ORDER BY t.depth, s.time_created, m.seq
`

export class SessionNotFoundError extends Error {
  readonly sessionID: string
  constructor(sessionID: string) {
    super(`Session not found: ${sessionID}`)
    this.name = "SessionNotFoundError"
    this.sessionID = sessionID
  }
}

// --- Input validation ---------------------------------------------------------

/**
 * Session ids are "ses_" + alphanumerics (OpenCode v2.x convention). Strict
 * validation keeps arbitrary strings out of the query path (tool input, RPC,
 * command) — anything else is rejected with a clean error before it reaches
 * the database.
 */
export const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9]+$/
export const SESSION_ID_MAX_LEN = 40

export function isValidSessionID(id: unknown): id is string {
  return typeof id === "string" && id.length <= SESSION_ID_MAX_LEN && SESSION_ID_PATTERN.test(id)
}

/**
 * Parse /token-usage command arguments: the per-message detail table is
 * requested with "messages", "detail", or "-m" as a standalone token.
 * Whitespace-aware (a leading \b before "-" never matches — "-" is not a word
 * character), so "-m" is detected at the start of the arg string or after
 * whitespace, and must end at whitespace or the end of the string.
 */
export function commandWantsDetail(text: string): boolean {
  return /(?:^|\s)(?:messages|detail|-m)(?:\s|$)/i.test(text ?? "")
}

// --- Small pure helpers -----------------------------------------------------

/** Thousands separators: 1234567 -> "1,234,567". */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n)) return "0"
  const rounded = Math.round(n)
  const sign = rounded < 0 ? "-" : ""
  const digits = Math.abs(rounded).toString()
  return sign + digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

/** Compact duration: 90061000 -> "1d 1h 1m". Sub-minute inputs keep seconds. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0m"
  const s = Math.floor(ms / 1000)
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  const parts: string[] = []
  if (d) parts.push(`${d}d`)
  if (h) parts.push(`${h}h`)
  if (m) parts.push(`${m}m`)
  if (!d && !h && sec) parts.push(`${sec}s`)
  return parts.length ? parts.join(" ") : "0m"
}

function num(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0
}

export function emptyTotals(): TokenTotals {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
}

export function addTotals(a: TokenTotals, b: TokenTotals): TokenTotals {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  }
}

/** Total tokens WITHOUT cache: input + output + reasoning. */
export function totalNoCache(t: TokenTotals): number {
  return t.input + t.output + t.reasoning
}

/** Total tokens WITH cache: input + output + reasoning + cacheRead + cacheWrite. */
export function totalWithCache(t: TokenTotals): number {
  return totalNoCache(t) + t.cacheRead + t.cacheWrite
}

/** With-cache sum — the per-session/per-model "Total" columns. */
export function totalTokens(t: TokenTotals): number {
  return totalWithCache(t)
}

/**
 * Escape a DB-derived string for safe interpolation into markdown — table
 * cells, headings, and inline prose alike. Every dynamic field that comes
 * from the session database (titles, agents, model ids, variants, provider
 * notes) MUST pass through here before rendering. Neutralizes:
 *   - backslash (the escape character itself — escaped first)
 *   - "|" (breaks table columns) -> "\|"
 *   - backticks (code spans) -> "\`"
 *   - "[" / "]" (link syntax: "[x](javascript:...)" renders as inert literal
 *     text once the brackets are escaped)
 *   - CR/LF/CRLF (row breaks) -> single space; other C0 control chars and
 *     DEL are dropped
 *   - a leading "#", ">", or "-" (heading/quote/list markers) -> backslash-
 *     escaped so the value can never start a markdown structure
 */
export function escapeCell(s: string): string {
  const out = s
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "\\`")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/\r\n|\r|\n/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
  return out.replace(/^([#>])/, "\\$1").replace(/^(-)(?=\s)/, "\\$1")
}

// --- Catalog decoding + matching (best-effort cost) -------------------------

import { gunzipSync } from "node:zlib"
import { homedir } from "node:os"

/** Raw catalog entry shapes (models.dev v11 catalog, gzip+base64 in kv). */
export interface RawCatalogCost {
  input?: number
  output?: number
  cache?: { read?: number; write?: number }
  tier?: { type?: string; size?: number }
}

export interface RawCatalogModel {
  id?: string
  modelID?: string
  providerID?: string
  cost?: RawCatalogCost[]
}

export interface RawCatalogProvider {
  info?: { id?: string }
  id?: string
  models?: RawCatalogModel[]
}

export interface RawDateCostCase {
  date?: { gte?: string; lte?: string }
  cost?: RawCatalogCost[]
}

export interface RawDateCost {
  providerID?: string
  modelID?: string
  cases?: RawDateCostCase[]
}

/** Decoded models.dev catalog file (kv row 'models-dev:v11:catalog'). */
export interface CatalogFile {
  providers: RawCatalogProvider[]
  dateCosts: RawDateCost[]
}

/**
 * Decode the kv catalog value: JSON { base: "<base64 of gzip(JSON)>", dateCosts }.
 * Throws on malformed input — callers must catch and continue WITHOUT cost.
 * The decompressed payload is capped at MAX_CATALOG_BYTES so a corrupt or
 * hostile (gzip-bomb) catalog entry cannot exhaust memory; exceeding the cap
 * throws, and callers degrade to a tokens-only report.
 */
export const MAX_CATALOG_BYTES = 32 * 1024 * 1024 // 32MB decompressed

export function decodeCatalog(kvValue: string): CatalogFile {
  const outer = JSON.parse(kvValue) as {
    base?: string
    dateCosts?: RawDateCost[]
  }
  if (typeof outer.base !== "string" || outer.base.length === 0) {
    throw new Error("catalog: missing base64 gzip payload")
  }
  const json = gunzipSync(Buffer.from(outer.base, "base64"), {
    maxOutputLength: MAX_CATALOG_BYTES,
  }).toString("utf8")
  const providers = JSON.parse(json) as RawCatalogProvider[]
  if (!Array.isArray(providers)) throw new Error("catalog: payload is not an array")
  return { providers, dateCosts: Array.isArray(outer.dateCosts) ? outer.dateCosts : [] }
}

/** Flattened, rate-normalized catalog entry. Rates are USD per 1M tokens. */
export interface CatalogModel {
  providerID: string
  /** Catalog model id, e.g. "qwen/qwen4-35b-a3b". */
  modelID: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

function pickBaseCost(cost: RawCatalogCost[] | undefined): RawCatalogCost | undefined {
  if (!Array.isArray(cost) || cost.length === 0) return undefined
  // Tiered pricing: entries without a tier are the base tier; if every entry
  // is tiered, use the smallest context tier. Best-effort only.
  const base = cost.find((c) => !c.tier)
  if (base) return base
  const tiered = cost
    .filter((c) => typeof c.tier?.size === "number")
    .sort((a, b) => (a.tier!.size! - b.tier!.size!))
  return tiered[0] ?? cost[0]
}

function rateFromCost(c: RawCatalogCost | undefined): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
  if (!c || typeof c.input !== "number" || typeof c.output !== "number") return undefined
  return {
    input: c.input,
    output: c.output,
    cacheRead: c.cache?.read ?? 0,
    cacheWrite: c.cache?.write ?? 0,
  }
}

/**
 * Flatten the raw catalog into rate entries. Applies dateCosts overrides
 * (cases whose date range contains `now`, default Date.now()).
 */
export function flattenCatalog(file: CatalogFile, now: number = Date.now()): CatalogModel[] {
  const out: CatalogModel[] = []
  for (const provider of file.providers) {
    const providerID = provider.info?.id ?? provider.id ?? ""
    for (const model of provider.models ?? []) {
      const modelID = model.id ?? model.modelID ?? ""
      if (!modelID) continue
      const providerIDResolved = model.providerID ?? providerID
      let rate = rateFromCost(pickBaseCost(model.cost))
      // dateCosts override: match providerID + catalog model id, date range.
      for (const dc of file.dateCosts) {
        if (dc.providerID !== providerIDResolved || dc.modelID !== modelID) continue
        for (const c of dc.cases ?? []) {
          const gte = c.date?.gte ? Date.parse(c.date.gte) : undefined
          const lte = c.date?.lte ? Date.parse(c.date.lte) : undefined
          if (gte !== undefined && !Number.isFinite(gte)) continue
          if (lte !== undefined && !Number.isFinite(lte)) continue
          if (gte !== undefined && now < gte) continue
          if (lte !== undefined && now >= lte) continue
          const overridden = rateFromCost(pickBaseCost(c.cost))
          if (overridden) rate = overridden
        }
      }
      if (!rate) continue // no pricing info -> not matchable
      out.push({ providerID: providerIDResolved, modelID, ...rate })
    }
  }
  return out
}

function normalizeID(s: string): string {
  return s.trim().toLowerCase()
}

/** Strip a trailing OpenCode context-size suffix: "qwen4-35b-a3b-200k" -> "qwen4-35b-a3b". */
function stripContextSuffix(s: string): string {
  return s.replace(/-\d+k$/, "")
}

/**
 * Match a session/message model id against the flattened catalog.
 * Deterministic preference order:
 *   1. same provider + exact id
 *   2. exact id (any provider)
 *   3. last path segment of the catalog id ("qwen/x" -> "x")
 *   4. same as 1-3 after stripping a trailing "-<n>k" context suffix
 * First match in catalog order wins. Undefined when nothing matches.
 *
 * Normalization is SYMMETRIC: both the query (model id AND provider id) and
 * the catalog side are trimmed + lowercased before comparison, so case and
 * whitespace differences match in both directions.
 */
export function matchCatalogModel(catalog: CatalogModel[], modelID: string, providerID?: string): CatalogModel | undefined {
  if (!modelID) return undefined
  const want = normalizeID(modelID)
  const wantStripped = stripContextSuffix(want)
  const wantProvider = providerID ? normalizeID(providerID) : undefined
  const lastSegment = (id: string) => {
    const i = id.lastIndexOf("/")
    return i >= 0 ? id.slice(i + 1) : id
  }
  const providerMatches = (c: CatalogModel) =>
    !wantProvider || normalizeID(c.providerID) === wantProvider
  const passes: Array<(c: CatalogModel) => boolean> = [
    (c) => normalizeID(c.modelID) === want && providerMatches(c),
    (c) => normalizeID(c.modelID) === want,
    (c) => normalizeID(lastSegment(c.modelID)) === want && providerMatches(c),
    (c) => normalizeID(lastSegment(c.modelID)) === want,
    (c) => stripContextSuffix(normalizeID(c.modelID)) === wantStripped && wantStripped !== want && providerMatches(c),
    (c) => stripContextSuffix(normalizeID(lastSegment(c.modelID))) === wantStripped && wantStripped !== want,
  ]
  for (const pass of passes) {
    const hit = catalog.find(pass)
    if (hit) return hit
  }
  return undefined
}

/**
 * USD cost of a token set at a per-1M rate.
 * models.dev convention: REASONING tokens bill at the OUTPUT rate (they are
 * generated tokens; catalogs price them as output, never as input).
 */
export function estimateTokensCost(tokens: TokenTotals, rate: { input: number; output: number; cacheRead: number; cacheWrite: number }): number {
  return (
    (tokens.input / 1_000_000) * rate.input +
    ((tokens.output + tokens.reasoning) / 1_000_000) * rate.output +
    (tokens.cacheRead / 1_000_000) * rate.cacheRead +
    (tokens.cacheWrite / 1_000_000) * rate.cacheWrite
  )
}

// --- Report assembly ---------------------------------------------------------

export interface BuildReportOptions {
  /** Flattened catalog for cost estimation; omit for tokens-only reports. */
  catalog?: CatalogModel[]
  /** Include the per-message detail list (RPC/tool default: tool true). */
  includeMessages?: boolean
  /** Epoch ms for generatedAt (tests pin this). */
  now?: number
  /** Root session id; defaults to the depth-0 group in the rows. */
  rootId?: string
}

interface SessionGroup {
  row: QueryRow
  messages: QueryRow[]
}

/**
 * Assemble the UsageReport from flat TREE_SQL rows. Rows must come from a
 * single root query (the caller checks for an empty result -> not found).
 */
export function buildReport(rows: QueryRow[], opts: BuildReportOptions = {}): UsageReport {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("buildReport: no rows")
  }

  // Group rows by session, preserving first-seen (level) sequence. Rows may
  // repeat a session id when the parent graph is cyclic (the depth-capped
  // CTE re-traverses the cycle): keep the shallowest traversal and ignore
  // deeper duplicates so messages are never double-counted.
  const groups: SessionGroup[] = []
  const byID = new Map<string, SessionGroup>()
  for (const row of rows) {
    let group = byID.get(row.id)
    if (!group) {
      group = { row, messages: [] }
      byID.set(row.id, group)
      groups.push(group)
    } else if (row.depth !== group.row.depth) {
      continue // cyclic re-traversal at a deeper level: skip
    }
    if (row.message_id != null) group.messages.push(row)
  }

  const catalog = opts.catalog
  const rateByKey = new Map<string, CostRate>()
  const unmatched = new Set<string>()
  const sessionCost = new Map<string, number>()
  // Memoize catalog lookups per (providerID, modelID) within this report:
  // repeated models across messages/sessions must not rescan the catalog.
  const matchCache = new Map<string, CatalogModel | undefined>()

  const tree: SessionUsage[] = groups.map((group) => {
    const row = group.row
    const model =
      row.session_model_id || row.session_provider_id
        ? {
            providerID: row.session_provider_id ?? "",
            id: row.session_model_id ?? "",
            ...(row.session_variant ? { variant: row.session_variant } : {}),
          }
        : undefined

    // Per-message cost (message-level model), best-effort.
    let cost = 0
    for (const msg of group.messages) {
      const tokens = messageTokens(msg)
      const providerID = msg.provider_id ?? ""
      const modelID = msg.model_id ?? ""
      if (!catalog || !modelID) {
        if (providerID) unmatched.add(providerID)
        continue
      }
      const cacheKey = `${providerID}\u0000${modelID}`
      let match = matchCache.get(cacheKey)
      if (match === undefined && !matchCache.has(cacheKey)) {
        match = matchCatalogModel(catalog, modelID, providerID || undefined)
        matchCache.set(cacheKey, match)
      }
      if (!match) {
        if (providerID) unmatched.add(providerID)
        continue
      }
      const variant = msg.variant ?? undefined
      const key = `${match.providerID}/${match.modelID}`
      let rate = rateByKey.get(key)
      if (!rate) {
        rate = {
          providerID: match.providerID,
          modelID: match.modelID,
          ...(variant ? { variant } : {}),
          input: match.input,
          output: match.output,
          cacheRead: match.cacheRead,
          cacheWrite: match.cacheWrite,
        }
        rateByKey.set(key, rate)
      }
      cost += estimateTokensCost(tokens, match)
    }
    sessionCost.set(row.id, cost)

    return {
      id: row.id,
      ...(row.parent_id ? { parentID: row.parent_id } : {}),
      ...(row.title ? { title: row.title } : {}),
      ...(row.agent ? { agent: row.agent } : {}),
      ...(model ? { model } : {}),
      depth: row.depth,
      tokens: {
        input: num(row.tokens_input),
        output: num(row.tokens_output),
        reasoning: num(row.tokens_reasoning),
        cacheRead: num(row.tokens_cache_read),
        cacheWrite: num(row.tokens_cache_write),
      },
      cost,
      messageCount: group.messages.length,
      timeCreated: num(row.session_time_created),
      timeUpdated: num(row.session_time_updated),
    }
  })

  const rootGroup = opts.rootId
    ? groups.find((g) => g.row.id === opts.rootId)
    : groups.find((g) => g.row.depth === 0)
  const root = tree.find((s) => s.id === rootGroup?.row.id) ?? tree[0]
  if (!root) throw new Error("buildReport: root session not found in rows")

  // Aggregate totals (authoritative) vs detail totals (surviving messages).
  const totals = emptyTotals()
  for (const session of tree) {
    totals.input += session.tokens.input
    totals.output += session.tokens.output
    totals.reasoning += session.tokens.reasoning
    totals.cacheRead += session.tokens.cacheRead
    totals.cacheWrite += session.tokens.cacheWrite
  }
  const detailTotals = emptyTotals()
  for (const group of groups) {
    for (const msg of group.messages) {
      const t = messageTokens(msg)
      detailTotals.input += t.input
      detailTotals.output += t.output
      detailTotals.reasoning += t.reasoning
      detailTotals.cacheRead += t.cacheRead
      detailTotals.cacheWrite += t.cacheWrite
    }
  }
  const delta: TokenTotals = {
    input: totals.input - detailTotals.input,
    output: totals.output - detailTotals.output,
    reasoning: totals.reasoning - detailTotals.reasoning,
    cacheRead: totals.cacheRead - detailTotals.cacheRead,
    cacheWrite: totals.cacheWrite - detailTotals.cacheWrite,
  }
  const hasDelta = Object.values(delta).some((v) => v !== 0)

  // Per-model breakdown from MESSAGE-level models.
  const modelGroups = new Map<string, ModelUsage & { sessionIDs: Set<string> }>()
  for (const group of groups) {
    for (const msg of group.messages) {
      const providerID = msg.provider_id ?? ""
      const modelID = msg.model_id ?? ""
      const variant = msg.variant ?? undefined
      const key = `${providerID}\u0000${modelID}\u0000${variant ?? ""}`
      let entry = modelGroups.get(key)
      if (!entry) {
        entry = {
          providerID,
          modelID,
          ...(variant ? { variant } : {}),
          sessions: 0,
          messages: 0,
          tokens: emptyTotals(),
          sessionIDs: new Set<string>(),
        }
        modelGroups.set(key, entry)
      }
      entry.sessionIDs.add(group.row.id)
      entry.messages += 1
      const t = messageTokens(msg)
      entry.tokens.input += t.input
      entry.tokens.output += t.output
      entry.tokens.reasoning += t.reasoning
      entry.tokens.cacheRead += t.cacheRead
      entry.tokens.cacheWrite += t.cacheWrite
    }
  }
  const perModel: ModelUsage[] = [...modelGroups.values()]
    .map(({ sessionIDs: _sessionIDs, ...usage }) => ({ ...usage, sessions: _sessionIDs.size }))
    .sort((a, b) => totalTokens(b.tokens) - totalTokens(a.tokens) || a.modelID.localeCompare(b.modelID))

  // Messages (detail) in tree order, seq order within a session.
  const messages: MessageUsage[] = []
  if (opts.includeMessages === true) {
    for (const group of groups) {
      const sorted = [...group.messages].sort((a, b) => num(a.seq) - num(b.seq))
      for (const msg of sorted) {
        messages.push({
          sessionID: group.row.id,
          messageID: msg.message_id!,
          seq: num(msg.seq),
          type: (msg.type === "compaction" ? "compaction" : "assistant") as MessageUsage["type"],
          ...(msg.message_agent ? { agent: msg.message_agent } : {}),
          model: { providerID: msg.provider_id ?? "", id: msg.model_id ?? "" },
          tokens: messageTokens(msg),
          timeCreated: num(msg.message_time_created),
        })
      }
    }
  }

  // Cost estimate summary.
  let costEstimate: CostEstimate | undefined
  if (catalog && catalog.length > 0) {
    const total = tree.reduce((sum, s) => sum + s.cost, 0)
    costEstimate = {
      total,
      matched: rateByKey.size > 0,
      rates: [...rateByKey.values()],
      note:
        "Estimated from per-message tokens using models.dev catalog rates matched across " +
        "providers (USD per 1M tokens). Best-effort: not authoritative billing.",
    }
  }

  // Providers without pricing (for the tokens-only note). Fall back to
  // session-level providers when no message-level provider was unmatched.
  const unmatchedProviders = [...unmatched].sort()
  if (unmatchedProviders.length === 0 && !costEstimate?.matched) {
    const seen = new Set<string>()
    for (const session of tree) {
      const providerID = session.model?.providerID
      if (providerID && !seen.has(providerID)) {
        seen.add(providerID)
        unmatchedProviders.push(providerID)
      }
    }
    unmatchedProviders.sort()
  }

  return {
    root,
    tree,
    totals,
    perModel,
    messages,
    generatedAt: opts.now ?? Date.now(),
    detailTotals,
    delta,
    hasDelta,
    ...(costEstimate ? { costEstimate } : {}),
    unmatchedProviders,
  }
}

function messageTokens(msg: QueryRow): TokenTotals {
  return {
    input: num(msg.tin),
    output: num(msg.tout),
    reasoning: num(msg.treas),
    cacheRead: num(msg.tcr),
    cacheWrite: num(msg.tcw),
  }
}

/**
 * Strip the internal analysis fields, leaving exactly the fixed RPC wire
 * shape: { root, tree, totals, perModel, messages, generatedAt }.
 */
export function toWireReport(report: UsageReport): {
  root: SessionUsage
  tree: SessionUsage[]
  totals: TokenTotals
  perModel: ModelUsage[]
  messages: MessageUsage[]
  generatedAt: number
} {
  return {
    root: report.root,
    tree: report.tree,
    totals: report.totals,
    perModel: report.perModel,
    messages: report.messages,
    generatedAt: report.generatedAt,
  }
}

// --- Markdown rendering ------------------------------------------------------

export interface RenderMarkdownOptions {
  /** Override the generated-at timestamp rendering (tests pin this). */
  now?: number
}

function modelLabel(model: ModelRef | undefined): string {
  if (!model) return "—"
  const base = model.providerID ? `${model.providerID}/${model.id}` : model.id
  return model.variant ? `${base} (${model.variant})` : base
}

function indent(depth: number): string {
  return "&nbsp;&nbsp;&nbsp;".repeat(Math.max(0, depth))
}

/**
 * Render the full markdown usage report. Pure string assembly from the
 * UsageReport — no IO, no clock (generatedAt is already on the report).
 */
export function renderMarkdown(report: UsageReport, _opts: RenderMarkdownOptions = {}): string {
  const { root, tree, totals } = report
  const lines: string[] = []

  // Header (every DB-derived field escaped: titles/agents/model ids come from
  // the session database and must never inject markdown structure)
  lines.push(`# Token Usage — ${escapeCell(root.title ?? "Untitled")} (${root.id})`)
  const duration = formatDuration(root.timeUpdated - root.timeCreated)
  lines.push(
    `Agent: ${escapeCell(root.agent ?? "—")} · Model: ${escapeCell(modelLabel(root.model))} · Duration: ${duration} · ` +
      `Sessions in tree: ${tree.length}`,
  )
  lines.push("")

  // Session tree table
  lines.push("## Session tree")
  lines.push("")
  lines.push("| Depth | Session | Agent | Model | Msgs | Input | Output | Reasoning | Cache R | Cache W | Total |")
  lines.push("|------:|---------|-------|-------|-----:|------:|------:|---------:|--------:|--------:|------:|")
  for (const session of tree) {
    lines.push(
      `| ${session.depth} | ${indent(session.depth)}${escapeCell(session.title ?? "(untitled)")} | ` +
        `${escapeCell(session.agent ?? "—")} | ${escapeCell(modelLabel(session.model))} | ${session.messageCount} | ` +
        `${formatTokens(session.tokens.input)} | ${formatTokens(session.tokens.output)} | ${formatTokens(session.tokens.reasoning)} | ` +
        `${formatTokens(session.tokens.cacheRead)} | ${formatTokens(session.tokens.cacheWrite)} | ${formatTokens(totalTokens(session.tokens))} |`,
    )
  }
  lines.push("")

  // Totals
  lines.push("## Totals (session + children)")
  lines.push("")
  lines.push(`- Input: ${formatTokens(totals.input)}`)
  lines.push(`- Output: ${formatTokens(totals.output)}`)
  lines.push(`- Reasoning: ${formatTokens(totals.reasoning)}`)
  lines.push(`- Cache read: ${formatTokens(totals.cacheRead)}`)
  lines.push(`- Cache write: ${formatTokens(totals.cacheWrite)}`)
  lines.push(`- **Total (no cache): ${formatTokens(totalNoCache(totals))}**`)
  lines.push(`- **Total (with cache): ${formatTokens(totalWithCache(totals))}**`)
  lines.push("")
  if (report.hasDelta) {
    const deltaTotal = totalTokens(report.delta)
    if (deltaTotal > 0) {
      lines.push(
        `> † This session tree includes ${formatTokens(deltaTotal)} tokens from deleted messages; ` +
          `the per-message detail sums only surviving messages.`,
      )
    } else {
      lines.push(
        `> † Session aggregates and per-message detail sums differ (${formatTokens(Math.abs(deltaTotal))} tokens); ` +
          `aggregates are authoritative.`,
      )
    }
    lines.push("")
  }

  // Per-model breakdown (message-level models)
  lines.push("## Model breakdown (per-message)")
  lines.push("")
  if (report.perModel.length === 0) {
    lines.push("_No token-bearing messages._")
  } else {
    lines.push("| Provider/Model | Variant | Sessions | Messages | Input | Output | Reasoning | Cache R/W | Total |")
    lines.push("|----------------|---------|---------:|---------:|------:|------:|---------:|----------:|------:|")
    for (const m of report.perModel) {
      lines.push(
        `| ${escapeCell(m.providerID)}/${escapeCell(m.modelID)} | ${escapeCell(m.variant ?? "—")} | ${m.sessions} | ${m.messages} | ` +
          `${formatTokens(m.tokens.input)} | ${formatTokens(m.tokens.output)} | ${formatTokens(m.tokens.reasoning)} | ` +
          `${formatTokens(m.tokens.cacheRead)} / ${formatTokens(m.tokens.cacheWrite)} | ${formatTokens(totalTokens(m.tokens))} |`,
      )
    }
  }
  lines.push("")

  // Cost estimate
  const estimate = report.costEstimate
  if (estimate && estimate.matched) {
    lines.push("## Cost estimate (best-effort)")
    lines.push("")
    lines.push(estimate.note)
    lines.push("")
    lines.push("| Provider/Model | Variant | Input /1M | Output /1M | Cache R /1M | Cache W /1M |")
    lines.push("|----------------|---------|----------:|-----------:|------------:|------------:|")
    for (const rate of estimate.rates) {
      lines.push(
        `| ${escapeCell(rate.providerID)}/${escapeCell(rate.modelID)} | ${escapeCell(rate.variant ?? "—")} | ` +
          `$${rate.input} | $${rate.output} | $${rate.cacheRead} | $${rate.cacheWrite} |`,
      )
    }
    lines.push("")
    lines.push(`**Estimated total: $${estimate.total.toFixed(4)}**`)
    lines.push("")
    for (const provider of report.unmatchedProviders) {
      lines.push(`No pricing data for provider '${escapeCell(provider)}' — tokens only.`)
    }
    if (report.unmatchedProviders.length > 0) lines.push("")
  } else if (report.unmatchedProviders.length > 0) {
    for (const provider of report.unmatchedProviders) {
      lines.push(`No pricing data for provider '${escapeCell(provider)}' — tokens only.`)
    }
    lines.push("")
  } else {
    lines.push("No pricing data available — tokens only.")
    lines.push("")
  }

  // Per-message detail
  if (report.messages.length > 0) {
    lines.push("## Per-message detail")
    lines.push("")
    const bySession = new Map<string, MessageUsage[]>()
    for (const msg of report.messages) {
      const list = bySession.get(msg.sessionID)
      if (list) list.push(msg)
      else bySession.set(msg.sessionID, [msg])
    }
    for (const session of tree) {
      const msgs = bySession.get(session.id)
      if (!msgs || msgs.length === 0) continue
      lines.push(`### ${escapeCell(session.title ?? "(untitled)")} (${session.id})`)
      lines.push("")
      lines.push("| Seq | Type | Model | Input | Output | Reasoning | Cache R/W |")
      lines.push("|----:|------|-------|------:|------:|---------:|----------:|")
      for (const msg of msgs) {
        lines.push(
          `| ${msg.seq} | ${msg.type} | ${escapeCell(msg.model.providerID)}/${escapeCell(msg.model.id)} | ` +
            `${formatTokens(msg.tokens.input)} | ${formatTokens(msg.tokens.output)} | ${formatTokens(msg.tokens.reasoning)} | ` +
            `${formatTokens(msg.tokens.cacheRead)} / ${formatTokens(msg.tokens.cacheWrite)} |`,
        )
      }
      lines.push("")
    }
  }

  lines.push(`---`)
  lines.push(`Generated: ${new Date(report.generatedAt).toISOString()}`)
  return lines.join("\n")
}

// --- dbPath resolution (pure: env + home injected for tests) -----------------

/**
 * Resolve the OpenCode SQLite database path:
 *   1. options.dbPath override — must be ABSOLUTE or "~"-prefixed (expanded
 *      against the home directory); relative/empty paths are rejected
 *   2. $XDG_DATA_HOME/opencode/opencode.db
 *   3. ~/.local/share/opencode/opencode.db
 *
 * Throws on an invalid dbPath option. Callers should catch and surface a
 * GENERIC error to end users, logging the details server-side.
 */
export function resolveDbPath(
  options?: { dbPath?: string },
  env: Record<string, string | undefined> = {},
  home?: string,
): string {
  if (options?.dbPath !== undefined) {
    const raw = options.dbPath.trim()
    if (!raw) throw new Error("dbPath option must not be empty")
    const resolved = raw === "~" || raw.startsWith("~/")
      ? (() => {
          const rest = raw.replace(/^~\/?/, "")
          const homeDir = home ?? homedir()
          return rest ? `${homeDir}/${rest}` : homeDir
        })()
      : raw
    if (!resolved.startsWith("/")) {
      throw new Error("dbPath option must be an absolute path or start with ~/")
    }
    return resolved
  }
  const xdg = env.XDG_DATA_HOME
  const base = xdg && xdg.length > 0 ? xdg : `${home ?? homedir()}/.local/share`
  return `${base}/opencode/opencode.db`
}
