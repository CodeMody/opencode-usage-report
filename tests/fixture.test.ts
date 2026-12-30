// Fixture-based integration test: a temp SQLite DB with a known 3-level tree
// (root + 2 children + 1 grandchild), the REAL TREE_SQL query, buildReport,
// and renderMarkdown. Asserts exact totals and markdown content.
//
// Tree (aggregates, session_v2.tokens_*):
//   ses_root    (build)   in 1000 out 500 reas 200 cr 300 cw 50   [3 msgs]
//   ses_child1  (explore) in  400 out 200 reas 100 cr   0 cw  0   [1 msg]
//   ses_child2  (general) in  100 out   0 reas   0 cr   0 cw  0   [0 msgs]
//   ses_grand   (explore) in  250 out 125 reas   0 cr   0 cw  0   [1 msg]
//
// Detail (surviving messages) sums: in 1000 out 500 reas 160 cr 100 cw 5
// -> delta (aggregates - detail): in 750 out 325 reas 140 cr 200 cw 45,
//    total 1460 -> "includes 1,460 tokens from deleted messages" footnote.
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  TREE_SQL,
  buildReport,
  renderMarkdown,
  toWireReport,
  type CatalogModel,
  type QueryRow,
} from "../logic.ts"

let dir: string
let db: DatabaseSync

const QWEN_RATE: CatalogModel = {
  providerID: "vultr",
  modelID: "qwen4-35b-a3b",
  input: 0.06,
  output: 0.36,
  cacheRead: 0.03,
  cacheWrite: 0,
}

function sessionRow(
  id: string,
  parentId: string | null,
  agent: string,
  title: string,
  model: { id: string; providerID: string; variant?: string } | null,
  t: { created: number; updated: number; input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number },
) {
  return {
    id,
    parent_id: parentId,
    agent,
    title,
    model: model ? JSON.stringify(model) : null,
    tokens_input: t.input,
    tokens_output: t.output,
    tokens_reasoning: t.reasoning,
    tokens_cache_read: t.cacheRead,
    tokens_cache_write: t.cacheWrite,
    time_created: t.created,
    time_updated: t.updated,
  }
}

function messageRow(
  id: string,
  sessionId: string,
  type: "assistant" | "compaction",
  seq: number,
  time: number,
  model: { id: string; providerID: string; variant?: string },
  tokens: { input: number; output: number; reasoning?: number; cache?: { read?: number; write?: number } },
  agent?: string,
) {
  return {
    id,
    session_id: sessionId,
    type,
    seq,
    time_created: time,
    data: JSON.stringify({
      ...(agent ? { agent } : {}),
      model,
      tokens: {
        input: tokens.input,
        output: tokens.output,
        reasoning: tokens.reasoning ?? 0,
        cache: { read: tokens.cache?.read ?? 0, write: tokens.cache?.write ?? 0 },
      },
    }),
  }
}

const SESSIONS = [
  sessionRow("ses_root", null, "build", "Root session", { id: "qwen4-35b-a3b", providerID: "basalt", variant: "high" },
    { created: 1000, updated: 2000, input: 1000, output: 500, reasoning: 200, cacheRead: 300, cacheWrite: 50 }),
  sessionRow("ses_child1", "ses_root", "explore", "Child one", { id: "qwen4-35b-a3b", providerID: "basalt" },
    { created: 1400, updated: 1800, input: 400, output: 200, reasoning: 100, cacheRead: 0, cacheWrite: 0 }),
  sessionRow("ses_child2", "ses_root", "general", "Child two", null,
    { created: 1450, updated: 1500, input: 100, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
  sessionRow("ses_grand", "ses_child1", "explore", "Grandchild", { id: "mistral5-nano", providerID: "basalt", variant: "low" },
    { created: 1600, updated: 1700, input: 250, output: 125, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
]

const MESSAGES = [
  messageRow("msg_1", "ses_root", "assistant", 1, 1100,
    { id: "qwen4-35b-a3b", providerID: "basalt", variant: "high" },
    { input: 100, output: 50, reasoning: 20, cache: { read: 30, write: 5 } }, "build"),
  messageRow("msg_2", "ses_root", "assistant", 2, 1200,
    { id: "qwen4-35b-a3b", providerID: "basalt", variant: "high" },
    { input: 200, output: 100, reasoning: 40, cache: { read: 60, write: 0 } }, "build"),
  messageRow("msg_3", "ses_root", "compaction", 3, 1300,
    { id: "qwen4-35b-a3b", providerID: "basalt", variant: "high" },
    { input: 50, output: 25, cache: { read: 10, write: 0 } }),
  messageRow("msg_4", "ses_child1", "assistant", 1, 1500,
    { id: "qwen4-35b-a3b", providerID: "basalt" },
    { input: 400, output: 200, reasoning: 100 }, "explore"),
  messageRow("msg_5", "ses_grand", "assistant", 1, 1650,
    { id: "mistral5-nano", providerID: "basalt", variant: "low" },
    { input: 250, output: 125 }, "explore"),
]

function queryTree(rootId: string): QueryRow[] {
  return db.prepare(TREE_SQL).all({ root: rootId }) as QueryRow[]
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), "usage-report-fixture-"))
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
  const insS = db.prepare(
    `INSERT INTO session_v2 (id, parent_id, agent, title, model, tokens_input, tokens_output,
      tokens_reasoning, tokens_cache_read, tokens_cache_write, time_created, time_updated)
     VALUES (:id, :parent_id, :agent, :title, :model, :tokens_input, :tokens_output,
      :tokens_reasoning, :tokens_cache_read, :tokens_cache_write, :time_created, :time_updated)`,
  )
  for (const s of SESSIONS) insS.run(s)
  const insM = db.prepare(
    `INSERT INTO session_message (id, session_id, type, seq, time_created, data)
     VALUES (:id, :session_id, :type, :seq, :time_created, :data)`,
  )
  for (const m of MESSAGES) insM.run(m)
})

after(() => {
  db?.close()
  rmSync(dir, { recursive: true, force: true })
})

test("TREE_SQL returns the full 3-level tree with message joins", () => {
  const rows = queryTree("ses_root")
  // 5 token-bearing messages + 1 null-message row for ses_child2 = 6 rows
  assert.equal(rows.length, 6)
  const ids = [...new Set(rows.map((r) => r.id))]
  assert.deepEqual(ids.sort(), ["ses_child1", "ses_child2", "ses_grand", "ses_root"])
  // level order: depth then time_created
  const order = [...new Set(rows.map((r) => r.id))]
  assert.deepEqual(order, ["ses_root", "ses_child1", "ses_child2", "ses_grand"])
  // child2 has no messages -> single row with NULL message columns
  const child2 = rows.filter((r) => r.id === "ses_child2")
  assert.equal(child2.length, 1)
  assert.equal(child2[0].message_id, null)
})

test("buildReport: exact tree, totals, delta, per-model, messages, cost", () => {
  const rows = queryTree("ses_root")
  const report = buildReport(rows, { catalog: [QWEN_RATE], includeMessages: true, now: 1234567890000 })

  // Tree: depth-first level order, 4 sessions
  assert.deepEqual(report.tree.map((s) => s.id), ["ses_root", "ses_child1", "ses_child2", "ses_grand"])
  assert.equal(report.root.id, "ses_root")
  assert.equal(report.root.depth, 0)
  assert.equal(report.tree.find((s) => s.id === "ses_grand")!.depth, 2)
  assert.equal(report.tree.find((s) => s.id === "ses_child2")!.messageCount, 0)
  assert.equal(report.tree.find((s) => s.id === "ses_root")!.messageCount, 3)

  // Aggregate totals (authoritative)
  assert.deepEqual(report.totals, { input: 1750, output: 825, reasoning: 300, cacheRead: 300, cacheWrite: 50 })

  // Detail totals + delta (deleted messages)
  assert.deepEqual(report.detailTotals, { input: 1000, output: 500, reasoning: 160, cacheRead: 100, cacheWrite: 5 })
  assert.deepEqual(report.delta, { input: 750, output: 325, reasoning: 140, cacheRead: 200, cacheWrite: 45 })
  assert.equal(report.hasDelta, true)

  // Per-model breakdown from MESSAGE-level models, sorted by total desc:
  // B (qwen4 no variant, 700) > A (qwen4 high, 690) > C (mistral5-nano, 375)
  assert.equal(report.perModel.length, 3)
  assert.deepEqual(
    report.perModel.map((m) => [m.providerID, m.modelID, m.variant ?? null, m.sessions, m.messages]),
    [
      ["basalt", "qwen4-35b-a3b", null, 1, 1],
      ["basalt", "qwen4-35b-a3b", "high", 1, 3],
      ["basalt", "mistral5-nano", "low", 1, 1],
    ],
  )
  assert.deepEqual(report.perModel[1].tokens, { input: 350, output: 175, reasoning: 60, cacheRead: 100, cacheWrite: 5 })

  // Messages: 5 detail rows, grouped by session (tree order), seq order within
  assert.equal(report.messages.length, 5)
  assert.deepEqual(report.messages.map((m) => m.messageID), ["msg_1", "msg_2", "msg_3", "msg_4", "msg_5"])
  assert.equal(report.messages[2].type, "compaction")
  assert.equal(report.messages[0].agent, "build")
  assert.deepEqual(report.messages[4].model, { providerID: "basalt", id: "mistral5-nano" })

  // Cost: qwen4 messages matched cross-provider (vultr rates); mistral5-nano unmatched.
  // Reasoning bills at the OUTPUT rate (models.dev convention):
  // msg1 32.1e-6 + msg2 64.2e-6 + msg3 12.3e-6 + msg4 132e-6 = 240.6e-6
  assert.ok(report.costEstimate?.matched)
  const closeTo = (a: number, b: number) => Math.abs(a - b) < 1e-12
  assert.ok(closeTo(report.costEstimate!.total, 240.6e-6))
  assert.ok(closeTo(report.tree.find((s) => s.id === "ses_root")!.cost, 108.6e-6))
  assert.ok(closeTo(report.tree.find((s) => s.id === "ses_child1")!.cost, 132e-6))
  assert.equal(report.tree.find((s) => s.id === "ses_grand")!.cost, 0)
  assert.deepEqual(report.unmatchedProviders, ["basalt"])

  // Wire shape: exactly the six fixed keys
  const wire = toWireReport(report)
  assert.deepEqual(Object.keys(wire).sort(), ["generatedAt", "messages", "perModel", "root", "totals", "tree"])
  assert.equal(wire.generatedAt, 1234567890000)
})

test("buildReport: includeMessages omitted -> empty messages array", () => {
  const rows = queryTree("ses_root")
  const report = buildReport(rows, { now: 1 })
  assert.deepEqual(report.messages, [])
  // totals still complete
  assert.equal(report.totals.input, 1750)
})

test("renderMarkdown: header, tree table, totals, footnote, models, cost, detail", () => {
  const rows = queryTree("ses_root")
  const report = buildReport(rows, { catalog: [QWEN_RATE], includeMessages: true, now: 1234567890000 })
  const md = renderMarkdown(report)

  // Header
  assert.ok(md.startsWith("# Token Usage — Root session (ses_root)"))
  assert.ok(md.includes("Agent: build"))
  assert.ok(md.includes("basalt/qwen4-35b-a3b (high)"))

  // Tree table: formatted numbers with thousands separators
  assert.ok(md.includes("| Depth | Session | Agent | Model | Msgs | Input | Output | Reasoning | Cache R | Cache W | Total |"))
  assert.ok(md.includes("1,000")) // root input
  assert.ok(md.includes("250")) // grand input

  // Totals section
  assert.ok(md.includes("- Input: 1,750"))
  assert.ok(md.includes("- Output: 825"))
  assert.ok(md.includes("- Reasoning: 300"))
  assert.ok(md.includes("- Cache read: 300"))
  assert.ok(md.includes("- Cache write: 50"))
  assert.ok(md.includes("**Total (no cache): 2,875**"))
  assert.ok(md.includes("**Total (with cache): 3,225**"))

  // Deleted-messages footnote (delta: 750+325+140+200+45 = 1,460)
  assert.ok(md.includes("includes 1,460 tokens from deleted messages"))

  // Per-model breakdown
  assert.ok(md.includes("## Model breakdown (per-message)"))
  assert.ok(md.includes("basalt/qwen4-35b-a3b"))
  assert.ok(md.includes("basalt/mistral5-nano"))

  // Cost estimate section
  assert.ok(md.includes("## Cost estimate (best-effort)"))
  assert.ok(md.includes("vultr/qwen4-35b-a3b"))
  assert.ok(md.includes("$0.06"))
  assert.ok(md.includes("**Estimated total: $0.0002**"))
  assert.ok(md.includes("No pricing data for provider 'basalt' — tokens only."))

  // Per-message detail, grouped per session
  assert.ok(md.includes("## Per-message detail"))
  assert.ok(md.includes("### Root session (ses_root)"))
  assert.ok(md.includes("### Grandchild (ses_grand)"))
  assert.ok(md.includes("| 1 | assistant | basalt/qwen4-35b-a3b | 100 | 50 | 20 | 30 / 5 |"))
  assert.ok(md.includes("| 3 | compaction |"))
  // child2 has no messages -> no subheader
  assert.ok(!md.includes("### Child two"))

  // Generated timestamp
  assert.ok(md.includes("Generated: 2009-02-13T23:31:30.000Z"))
})

test("renderMarkdown: no messages requested -> no detail section", () => {
  const rows = queryTree("ses_root")
  const report = buildReport(rows, { catalog: [QWEN_RATE], includeMessages: false, now: 1 })
  const md = renderMarkdown(report)
  assert.ok(!md.includes("## Per-message detail"))
  assert.ok(md.includes("**Total (no cache): 2,875**"))
  assert.ok(md.includes("**Total (with cache): 3,225**"))
})

test("buildReport: rootId override picks the right root", () => {
  const rows = queryTree("ses_root")
  const report = buildReport(rows, { rootId: "ses_root", now: 1 })
  assert.equal(report.root.id, "ses_root")
})
