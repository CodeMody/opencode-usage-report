// Edge-case tests: childless sessions, error messages without tokens,
// compaction-only sessions, aggregates-vs-detail delta footnotes, plus unit
// coverage of the pure helpers (formatting, dbPath resolution, catalog
// decode/match, cost estimation, wire stripping).
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { gzipSync } from "node:zlib"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  TREE_SQL,
  buildReport,
  renderMarkdown,
  formatTokens,
  formatDuration,
  resolveDbPath,
  decodeCatalog,
  flattenCatalog,
  matchCatalogModel,
  estimateTokensCost,
  emptyTotals,
  totalNoCache,
  totalWithCache,
  totalTokens,
  toWireReport,
  type QueryRow,
} from "../logic.ts"

let dir: string
let db: DatabaseSync

function insertSession(s: Record<string, unknown>) {
  db.prepare(
    `INSERT INTO session_v2 (id, parent_id, agent, title, model, tokens_input, tokens_output,
      tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated)
     VALUES (:id, :parent_id, :agent, :title, :model, :tokens_input, :tokens_output,
      :tokens_reasoning, :tokens_cache_read, :tokens_cache_write, :time_created, :time_updated)`,
  ).run({
    parent_id: null,
    agent: "",
    title: "",
    model: null,
    tokens_input: 0,
    tokens_output: 0,
    tokens_reasoning: 0,
    tokens_cache_read: 0,
    tokens_cache_write: 0,
    time_created: 0,
    time_updated: 0,
    ...s,
  })
}

function insertMessage(m: Record<string, unknown>) {
  db.prepare(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, data)
     VALUES (:id, :session_id, :type, :seq, :time_created, :data)`,
  ).run({ seq: 1, time_created: 0, ...m })
}

function queryTree(rootId: string): QueryRow[] {
  return db.prepare(TREE_SQL).all({ root: rootId }) as QueryRow[]
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), "usage-report-edge-"))
  db = new DatabaseSync(join(dir, "test.db"))
  db.exec(`
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      agent TEXT,
      title TEXT,
      model TEXT,
      tokens_input INTEGER,
      tokens_output INTEGER,
      tokens_reasoning INTEGER,
      tokens_cache_read INTEGER,
      tokens_cache_write INTEGER,
      time_created INTEGER,
      time_updated INTEGER
    );
    CREATE TABLE session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      type TEXT,
      seq INTEGER,
      time_created INTEGER,
      data TEXT
    );
  `)
})

after(() => {
  db?.close()
  rmSync(dir, { recursive: true, force: true })
})

// --- Session with no children ------------------------------------------------

test("childless session: single-row tree, aggregates == detail, no footnote", () => {
  insertSession({
    id: "ses_alone",
    title: "Solo",
    agent: "build",
    model: JSON.stringify({ id: "m1", providerID: "p1" }),
    tokens_input: 300,
    tokens_output: 100,
    tokens_reasoning: 10,
    tokens_cache_read: 20,
    tokens_cache_write: 5,
    time_created: 10,
    time_updated: 20,
  })
  insertMessage({
    id: "msg_alone_1",
    session_id: "ses_alone",
    type: "assistant",
    data: JSON.stringify({
      model: { id: "m1", providerID: "p1" },
      tokens: { input: 300, output: 100, reasoning: 10, cache: { read: 20, write: 5 } },
    }),
  })

  const rows = queryTree("ses_alone")
  assert.equal(rows.length, 1)
  const report = buildReport(rows, { includeMessages: true, now: 1 })
  assert.equal(report.tree.length, 1)
  assert.equal(report.root.id, "ses_alone")
  assert.deepEqual(report.totals, { input: 300, output: 100, reasoning: 10, cacheRead: 20, cacheWrite: 5 })
  assert.equal(report.hasDelta, false)

  const md = renderMarkdown(report)
  assert.ok(!md.includes("deleted messages"))
  assert.ok(md.includes("**Total (no cache): 410**"))
  assert.ok(md.includes("**Total (with cache): 435**"))
})

// --- Error messages carry no tokens ------------------------------------------

test("error messages (finish=error, no tokens) are excluded; aggregate delta footnoted", () => {
  insertSession({
    id: "ses_err",
    title: "With error",
    tokens_input: 500, // aggregate counts everything that ever existed
    tokens_output: 200,
    time_created: 10,
    time_updated: 20,
  })
  insertMessage({
    id: "msg_err_ok",
    session_id: "ses_err",
    type: "assistant",
    seq: 1,
    data: JSON.stringify({
      finish: "tool-calls",
      model: { id: "m1", providerID: "p1" },
      tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  })
  insertMessage({
    id: "msg_err_bad",
    session_id: "ses_err",
    type: "assistant",
    seq: 2,
    data: JSON.stringify({
      finish: "error",
      model: { id: "m1", providerID: "p1" },
      // NO tokens field
    }),
  })

  const rows = queryTree("ses_err")
  // The error message row is filtered out by the IS NOT NULL join condition.
  assert.equal(rows.length, 1)
  assert.equal(rows[0].message_id, "msg_err_ok")

  const report = buildReport(rows, { includeMessages: true, now: 1 })
  assert.equal(report.messages.length, 1)
  assert.equal(report.messages[0].messageID, "msg_err_ok")
  assert.deepEqual(report.detailTotals, { input: 100, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0 })
  assert.equal(report.hasDelta, true) // 400 input + 150 output from deleted/absent messages

  const md = renderMarkdown(report)
  assert.ok(md.includes("includes 550 tokens from deleted messages"))
})

// --- Compaction messages are included -----------------------------------------

test("compaction-only session: compaction message appears in detail + per-model", () => {
  insertSession({
    id: "ses_compact",
    title: "Compacted",
    tokens_input: 80,
    tokens_output: 40,
    time_created: 10,
    time_updated: 20,
  })
  insertMessage({
    id: "msg_compact_1",
    session_id: "ses_compact",
    type: "compaction",
    seq: 1,
    data: JSON.stringify({
      model: { id: "m1", providerID: "p1", variant: "high" },
      tokens: { input: 80, output: 40, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  })

  const rows = queryTree("ses_compact")
  const report = buildReport(rows, { includeMessages: true, now: 1 })
  assert.equal(report.messages.length, 1)
  assert.equal(report.messages[0].type, "compaction")
  assert.equal(report.perModel.length, 1)
  assert.equal(report.perModel[0].variant, "high")
  assert.deepEqual(report.totals, { input: 80, output: 40, reasoning: 0, cacheRead: 0, cacheWrite: 0 })
  assert.equal(report.hasDelta, false)
})

// --- Delta footnote phrasing ---------------------------------------------------

test("negative delta (detail > aggregates) uses the neutral 'differ' footnote", () => {
  insertSession({
    id: "ses_neg",
    title: "Odd",
    tokens_input: 10, // aggregates LOWER than the surviving detail (artificial)
    tokens_output: 0,
    time_created: 10,
    time_updated: 20,
  })
  insertMessage({
    id: "msg_neg_1",
    session_id: "ses_neg",
    type: "assistant",
    data: JSON.stringify({
      model: { id: "m1", providerID: "p1" },
      tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  })

  const rows = queryTree("ses_neg")
  const report = buildReport(rows, { now: 1 })
  assert.equal(report.hasDelta, true)
  assert.equal(report.delta.input, -90)
  const md = renderMarkdown(report)
  assert.ok(md.includes("aggregates and per-message detail sums differ"))
  assert.ok(!md.includes("from deleted messages"))
})

// --- No catalog: tokens-only report --------------------------------------------

test("no catalog: tokens-only report with provider note", () => {
  insertSession({
    id: "ses_nocat",
    title: "No catalog",
    tokens_input: 50,
    tokens_output: 25,
    time_created: 10,
    time_updated: 20,
  })
  insertMessage({
    id: "msg_nocat_1",
    session_id: "ses_nocat",
    type: "assistant",
    data: JSON.stringify({
      model: { id: "m1", providerID: "basalt" },
      tokens: { input: 50, output: 25, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  })

  const rows = queryTree("ses_nocat")
  const report = buildReport(rows, { now: 1 }) // no catalog at all
  assert.equal(report.costEstimate, undefined)
  assert.deepEqual(report.unmatchedProviders, ["basalt"])
  const md = renderMarkdown(report)
  assert.ok(md.includes("No pricing data for provider 'basalt' — tokens only."))
  assert.ok(!md.includes("Cost estimate"))
})

// --- Pure helper units ----------------------------------------------------------

test("formatTokens: thousands separators", () => {
  assert.equal(formatTokens(0), "0")
  assert.equal(formatTokens(999), "999")
  assert.equal(formatTokens(1000), "1,000")
  assert.equal(formatTokens(1234567), "1,234,567")
  assert.equal(formatTokens(-1500), "-1,500")
  assert.equal(formatTokens(1234.6), "1,235")
})

test("formatDuration: compact d/h/m/s", () => {
  assert.equal(formatDuration(0), "0m")
  assert.equal(formatDuration(45_000), "45s")
  assert.equal(formatDuration(90_000), "1m 30s")
  assert.equal(formatDuration(3_600_000 + 60_000), "1h 1m")
  assert.equal(formatDuration(86_400_000 + 3_600_000), "1d 1h")
})

test("totalNoCache / totalWithCache: cache excluded vs included", () => {
  const t = { input: 300, output: 100, reasoning: 10, cacheRead: 20, cacheWrite: 5 }
  assert.equal(totalNoCache(t), 410) // input + output + reasoning
  assert.equal(totalWithCache(t), 435) // + cacheRead + cacheWrite
  assert.equal(totalTokens(t), totalWithCache(t)) // alias: table columns stay with-cache
  assert.equal(totalNoCache(emptyTotals()), 0)
  assert.equal(totalWithCache(emptyTotals()), 0)
})

test("resolveDbPath: option > XDG_DATA_HOME > ~/.local/share", () => {
  assert.equal(resolveDbPath({ dbPath: "/custom/db.sqlite" }), "/custom/db.sqlite")
  assert.equal(
    resolveDbPath({}, { XDG_DATA_HOME: "/xdg" }, "/home/u"),
    "/xdg/opencode/opencode.db",
  )
  assert.equal(resolveDbPath({}, {}, "/home/u"), "/home/u/.local/share/opencode/opencode.db")
  assert.equal(resolveDbPath({}, { XDG_DATA_HOME: "" }, "/home/u"), "/home/u/.local/share/opencode/opencode.db")
})

test("decodeCatalog + flattenCatalog: base64 gzip payload, base tier selection", () => {
  const providers = [
    {
      info: { id: "vultr" },
      models: [
        {
          id: "qwen4-35b-a3b",
          providerID: "vultr",
          cost: [
            { input: 0.06, output: 0.36, cache: { read: 0.03, write: 0 } },
            { input: 0.12, output: 0.72, cache: { read: 0.06, write: 0 }, tier: { type: "context", size: 200000 } },
          ],
        },
        { id: "free-model", providerID: "vultr", cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] },
        { id: "no-cost-model", providerID: "vultr" }, // no cost -> not matchable
      ],
    },
  ]
  const kvValue = JSON.stringify({
    base: gzipSync(JSON.stringify(providers)).toString("base64"),
    dateCosts: [],
  })
  const file = decodeCatalog(kvValue)
  assert.equal(file.providers.length, 1)
  const flat = flattenCatalog(file, Date.parse("2026-06-01"))
  assert.equal(flat.length, 2) // no-cost-model excluded
  const qwen = flat.find((m) => m.modelID === "qwen4-35b-a3b")!
  assert.deepEqual(
    { input: qwen.input, output: qwen.output, cacheRead: qwen.cacheRead, cacheWrite: qwen.cacheWrite },
    { input: 0.06, output: 0.36, cacheRead: 0.03, cacheWrite: 0 },
  ) // base tier, not the 200k tier
})

test("decodeCatalog rejects malformed payloads", () => {
  assert.throws(() => decodeCatalog("{}"))
  assert.throws(() => decodeCatalog("not json"))
})

test("flattenCatalog applies dateCosts overrides inside the date range", () => {
  const providers = [
    {
      info: { id: "lowrouter" },
      models: [{ id: "auto/gemini-x", providerID: "lowrouter", cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }] }],
    },
  ]
  const file = {
    providers,
    dateCosts: [
      {
        providerID: "lowrouter",
        modelID: "auto/gemini-x",
        cases: [
          { date: { gte: "2020-01-01", lte: "2025-01-01" }, cost: [{ input: 9, output: 9, cache: { read: 0, write: 0 } }] },
          { date: { gte: "2026-01-01" }, cost: [{ input: 5, output: 5, cache: { read: 0, write: 0 } }] },
        ],
      },
    ],
  }
  const now = Date.parse("2026-06-01")
  const flat = flattenCatalog(file, now)
  assert.equal(flat[0].input, 5) // second case applies
  const before = flattenCatalog(file, Date.parse("2023-01-01"))
  assert.equal(before[0].input, 9) // first case applies
  const afterRange = flattenCatalog(file, Date.parse("2027-06-01"))
  assert.equal(afterRange[0].input, 5) // gte-only case still applies
})

test("matchCatalogModel: exact, provider-scoped, last segment, context suffix", () => {
  const catalog = [
    { providerID: "openrouter", modelID: "qwen/qwen4-35b-a3b", input: 0.06, output: 0.36, cacheRead: 0.003, cacheWrite: 0 },
    { providerID: "vultr", modelID: "qwen4-35b-a3b", input: 0.05, output: 0.3, cacheRead: 0.02, cacheWrite: 0 },
  ]
  // exact id wins over segment match (catalog order: openrouter first)
  assert.equal(matchCatalogModel(catalog, "qwen/qwen4-35b-a3b")?.providerID, "openrouter")
  // plain id: exact match on vultr entry
  assert.equal(matchCatalogModel(catalog, "qwen4-35b-a3b")?.providerID, "vultr")
  // provider-scoped exact: basalt is not a catalog provider -> falls to unscoped exact
  assert.equal(matchCatalogModel(catalog, "qwen4-35b-a3b", "basalt")?.providerID, "vultr")
  // context-size suffix stripped
  assert.equal(matchCatalogModel(catalog, "qwen4-35b-a3b-200k")?.providerID, "vultr")
  // no match
  assert.equal(matchCatalogModel(catalog, "totally-unknown"), undefined)
  assert.equal(matchCatalogModel(catalog, ""), undefined)
})

test("estimateTokensCost: USD per 1M tokens", () => {
  const rate = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 }
  assert.equal(estimateTokensCost({ input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, rate), 1)
  assert.equal(estimateTokensCost({ input: 0, output: 500_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, rate), 1)
  assert.equal(estimateTokensCost({ input: 0, output: 0, reasoning: 0, cacheRead: 2_000_000, cacheWrite: 0 }, rate), 1)
  assert.equal(estimateTokensCost(emptyTotals(), rate), 0)
})

test("toWireReport strips internal analysis fields", () => {
  const report = {
    root: { id: "x", depth: 0, tokens: emptyTotals(), cost: 0, messageCount: 0, timeCreated: 0, timeUpdated: 0 },
    tree: [],
    totals: emptyTotals(),
    perModel: [],
    messages: [],
    generatedAt: 1,
    detailTotals: emptyTotals(),
    delta: emptyTotals(),
    hasDelta: false,
    unmatchedProviders: [],
  }
  const wire = toWireReport(report)
  assert.deepEqual(Object.keys(wire).sort(), ["generatedAt", "messages", "perModel", "root", "totals", "tree"])
})
