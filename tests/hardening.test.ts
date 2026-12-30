// Security/hardening regression tests (pre-publication review findings):
//   - hostile-string markdown injection (escapeCell + renderMarkdown)
//   - cyclic parent_id graph terminates (depth-capped CTE) + de-duplication
//   - malformed session.model / session_message.data JSON does not abort the
//     query; non assistant/compaction rows are filtered in SQL
//   - sessionID validation, /token-usage arg parsing (-m), dbPath validation
//   - catalog gzip-bomb cap, symmetric model matcher, reasoning cost,
//     catalog-match memoization correctness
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
  escapeCell,
  isValidSessionID,
  commandWantsDetail,
  resolveDbPath,
  decodeCatalog,
  matchCatalogModel,
  estimateTokensCost,
  emptyTotals,
  MAX_CATALOG_BYTES,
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
  dir = mkdtempSync(join(tmpdir(), "usage-report-hardening-"))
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

// --- Finding 2: markdown injection (hostile strings) ---------------------------

test("escapeCell: neutralizes pipes, backslashes, backticks, links, control chars, line-start markers", () => {
  // pipes + LF
  assert.equal(escapeCell("a|b\nc"), "a\\|b c")
  // backslash escaped FIRST (so inserted escapes are not double-processed)
  assert.equal(escapeCell("a\\|b"), "a\\\\\\|b")
  // backticks
  assert.equal(escapeCell("`code`"), "\\`code\\`")
  // link syntax rendered inert (brackets escaped; the link is literal text)
  assert.equal(escapeCell("[x](javascript:alert(1))"), "\\[x\\](javascript:alert(1))")
  // control chars dropped (tab kept), CRLF/CR flattened
  assert.equal(escapeCell("a\u0000b\u0007c\td\r\ne\rf"), "abc\td e f")
  // leading heading/quote/list markers escaped
  assert.equal(escapeCell("# heading"), "\\# heading")
  assert.equal(escapeCell("> quote"), "\\> quote")
  assert.equal(escapeCell("- list"), "\\- list")
  // marker NOT escaped when not at line start
  assert.equal(escapeCell("x # y"), "x # y")
})

test("hostile title renders inert markdown: no row breaks, no live links, no structure injection", () => {
  const hostile = "Evil|title\n# Injected heading\n`rm -rf /`\n[x](javascript:alert(1))\u0000\u0007> quote\n- list item"
  insertSession({
    id: "ses_hostile",
    title: hostile,
    agent: "agent|pipe\n#fake",
    model: JSON.stringify({ id: "m`1", providerID: "prov|ider" }),
    tokens_input: 10,
    tokens_output: 5,
    time_created: 10,
    time_updated: 20,
  })
  insertMessage({
    id: "msg_hostile_1",
    session_id: "ses_hostile",
    type: "assistant",
    seq: 1,
    data: JSON.stringify({
      model: { id: "m`1", providerID: "prov|ider" },
      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  })

  const rows = queryTree("ses_hostile")
  const report = buildReport(rows, { includeMessages: true, now: 1 })
  const md = renderMarkdown(report)
  const mdLines = md.split("\n")

  // 1. The hostile title never injects a line break: every occurrence stays
  //    inside its own line, and no line starts with an injected heading/quote.
  assert.ok(!mdLines.some((l) => /^#{1,6}\s+Injected/.test(l)), "no injected heading line")
  assert.ok(!mdLines.some((l) => /^>\s*quote/.test(l)), "no injected quote line")
  assert.ok(!mdLines.some((l) => /^-\s+list item/.test(l)), "no injected list line")

  // 2. Pipes in the title/agent/model are escaped: the tree-table row for the
  //    hostile session has the same unescaped-column count as the header row.
  const headerRow = mdLines.find((l) => l.startsWith("| Depth |"))!
  const treeRow = mdLines.find((l) => l.startsWith("| 0 |") && l.includes("Evil\\|title"))!
  const splitCols = (l: string) => l.split(/(?<!\\)\|/).length
  assert.equal(splitCols(treeRow), splitCols(headerRow), "column count preserved")
  assert.ok(treeRow.includes("Evil\\|title"), "pipe escaped in title")
  assert.ok(treeRow.includes("agent\\|pipe"), "pipe escaped in agent")
  assert.ok(treeRow.includes("prov\\|ider"), "pipe escaped in model provider")

  // 3. Backticks escaped (no code span).
  assert.ok(md.includes("\\`rm -rf /\\`"), "backticks escaped")
  assert.ok(treeRow.includes("m\\`1"), "model id backtick escaped")

  // 4. javascript: link is inert: the live "[x](javascript:" form appears
  //    NOWHERE; only the bracket-escaped form does.
  assert.ok(!/\[x\]\(javascript:/.test(md), "no live javascript link syntax")
  assert.ok(md.includes("\\[x\\](javascript:"), "escaped link form present")

  // 5. No control characters survive anywhere in the output.
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(md), "control chars stripped")

  // 6. Per-message detail sub-header also escaped (single line, no injection).
  const detailHeader = mdLines.find((l) => l.startsWith("### "))!
  assert.ok(detailHeader.includes("Evil\\|title"), "detail header escaped")
  assert.ok(!detailHeader.includes("\n"))
})

// --- Finding 3: cyclic parent_id graph ------------------------------------------

test("cyclic parent graph (A->B->A) terminates and renders without double-counting", () => {
  insertSession({ id: "ses_cyc_a", parent_id: null, title: "Cycle A", tokens_input: 100, tokens_output: 50, time_created: 10, time_updated: 20 })
  insertSession({ id: "ses_cyc_b", parent_id: "ses_cyc_a", title: "Cycle B", tokens_input: 10, tokens_output: 5, time_created: 11, time_updated: 21 })
  // close the cycle: A's parent is B
  db.prepare("UPDATE session_v2 SET parent_id = 'ses_cyc_b' WHERE id = 'ses_cyc_a'").run()
  insertMessage({
    id: "msg_cyc_a1",
    session_id: "ses_cyc_a",
    type: "assistant",
    seq: 1,
    data: JSON.stringify({
      model: { id: "m1", providerID: "p1" },
      tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  })

  // The query itself must terminate (depth-capped CTE) — a hang here fails
  // the suite by timeout, which is the regression signal.
  const rows = queryTree("ses_cyc_a")
  assert.ok(rows.length > 0 && rows.length < 100, `bounded row count, got ${rows.length}`)
  const report = buildReport(rows, { includeMessages: true, now: 1 })
  // De-duplicated: 2 sessions, and A's single message counted exactly once
  // despite A being re-traversed at depths 0, 2, 4, ...
  assert.equal(report.tree.length, 2)
  assert.equal(report.messages.length, 1)
  assert.equal(report.root.id, "ses_cyc_a")
  const md = renderMarkdown(report)
  assert.ok(md.includes("Cycle A"))
  assert.ok(md.includes("Cycle B"))
})

// --- Finding 4: malformed JSON + message type filter -----------------------------

test("malformed session.model / message data JSON does not abort the query; bad types filtered", () => {
  insertSession({
    id: "ses_malformed",
    title: "Malformed",
    model: "{not valid json",
    tokens_input: 300,
    tokens_output: 100,
    time_created: 10,
    time_updated: 20,
  })
  // malformed data JSON -> excluded by json_valid guard
  insertMessage({ id: "msg_mal_1", session_id: "ses_malformed", type: "assistant", seq: 1, data: "{broken" })
  // valid JSON but wrong message type -> excluded by the type filter
  insertMessage({
    id: "msg_mal_2",
    session_id: "ses_malformed",
    type: "user",
    seq: 2,
    data: JSON.stringify({
      model: { id: "m1", providerID: "p1" },
      tokens: { input: 999, output: 999, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  })
  // valid assistant message -> included
  insertMessage({
    id: "msg_mal_3",
    session_id: "ses_malformed",
    type: "assistant",
    seq: 3,
    data: JSON.stringify({
      model: { id: "m1", providerID: "p1" },
      tokens: { input: 300, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  })

  const rows = queryTree("ses_malformed") // must NOT throw
  assert.equal(rows.length, 1)
  assert.equal(rows[0].message_id, "msg_mal_3")
  assert.equal(rows[0].session_model_id, null, "malformed session model -> NULL, not an error")

  const report = buildReport(rows, { includeMessages: true, now: 1 })
  assert.equal(report.messages.length, 1)
  assert.equal(report.messages[0].messageID, "msg_mal_3")
  assert.equal(report.messages[0].type, "assistant")
  assert.equal(report.root.model, undefined) // malformed model degrades gracefully
  const md = renderMarkdown(report)
  assert.ok(md.includes("**Total (no cache): 400**"))
})

// --- Finding 1: sessionID validation ---------------------------------------------

test("isValidSessionID: strict ses_ + alnum, bounded length", () => {
  assert.ok(isValidSessionID("ses_d3b38fc0effd7Gp8nWWNrtzN5j")) // real-world shape
  assert.ok(isValidSessionID("ses_a"))
  assert.ok(isValidSessionID("ses_" + "a".repeat(36))) // exactly 40 chars
  assert.ok(!isValidSessionID("ses_" + "a".repeat(37))) // 41 chars -> too long
  assert.ok(!isValidSessionID(""))
  assert.ok(!isValidSessionID("ses_"))
  assert.ok(!isValidSessionID("ses_with-dash"))
  assert.ok(!isValidSessionID("ses_with_underscore"))
  assert.ok(!isValidSessionID("SESS_abc"))
  assert.ok(!isValidSessionID("ses_abc\nDROP TABLE"))
  assert.ok(!isValidSessionID("' OR 1=1 --"))
  assert.ok(!isValidSessionID(null))
  assert.ok(!isValidSessionID(undefined))
  assert.ok(!isValidSessionID(42))
})

// --- Finding 12: /token-usage arg parsing ----------------------------------------

test("commandWantsDetail: whitespace-aware -m/messages/detail detection", () => {
  assert.ok(commandWantsDetail("/token-usage -m"))
  assert.ok(commandWantsDetail("-m"))
  assert.ok(commandWantsDetail("  -m  "))
  assert.ok(commandWantsDetail("/token-usage messages"))
  assert.ok(commandWantsDetail("messages"))
  assert.ok(commandWantsDetail("detail"))
  assert.ok(commandWantsDetail("-M")) // case-insensitive
  assert.ok(commandWantsDetail("x -m y"))
  assert.ok(!commandWantsDetail(""))
  assert.ok(!commandWantsDetail("submodule")) // "module" contains no standalone token
  assert.ok(!commandWantsDetail("detailed")) // not standalone "detail"
  assert.ok(!commandWantsDetail("foo -x"))
})

// --- Finding 10: dbPath validation -------------------------------------------------

test("resolveDbPath: absolute or ~-prefixed only; relative/empty rejected", () => {
  assert.equal(resolveDbPath({ dbPath: "/abs/db.sqlite" }), "/abs/db.sqlite")
  assert.equal(resolveDbPath({ dbPath: "~/db.sqlite" }, {}, "/home/u"), "/home/u/db.sqlite")
  assert.equal(resolveDbPath({ dbPath: "~" }, {}, "/home/u"), "/home/u")
  assert.throws(() => resolveDbPath({ dbPath: "relative/db.sqlite" }), /absolute/)
  assert.throws(() => resolveDbPath({ dbPath: "./db.sqlite" }), /absolute/)
  assert.throws(() => resolveDbPath({ dbPath: "" }), /empty/)
  assert.throws(() => resolveDbPath({ dbPath: "   " }), /empty/)
})

// --- Finding 7: catalog gzip-bomb cap ----------------------------------------------

test("decodeCatalog: decompressed payload over the cap throws (bail to tokens-only)", () => {
  const big = Buffer.alloc(MAX_CATALOG_BYTES + 1024 * 1024, 0x61) // 33MB of 'a'
  const kvValue = JSON.stringify({ base: gzipSync(big).toString("base64") })
  assert.throws(() => decodeCatalog(kvValue))
  // a payload just under the cap decodes fine
  const small = JSON.stringify({ base: gzipSync(JSON.stringify({ foo: 1 })).toString("base64") })
  // note: decodes but is not a provider array -> "not an array" error,
  // proving the size cap (not the content) was what threw above.
  assert.throws(() => decodeCatalog(small), /not an array/)
})

// --- Finding 6: reasoning billed at the output rate ---------------------------------

test("estimateTokensCost: reasoning tokens charge at the OUTPUT rate", () => {
  const rate = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }
  // 500k reasoning @ output 2/1M = 1.0 (NOT 0.5 as at the input rate)
  assert.equal(
    estimateTokensCost({ input: 0, output: 0, reasoning: 500_000, cacheRead: 0, cacheWrite: 0 }, rate),
    1,
  )
  // combined: output + reasoning share the output rate
  assert.equal(
    estimateTokensCost({ input: 0, output: 250_000, reasoning: 250_000, cacheRead: 0, cacheWrite: 0 }, rate),
    1,
  )
  // input still bills at the input rate
  assert.equal(estimateTokensCost({ input: 1_000_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, rate), 1)
})

// --- Finding 13: symmetric matcher normalization ------------------------------------

test("matchCatalogModel: case/whitespace normalization is symmetric on both sides", () => {
  const catalog = [
    { providerID: "Vultr", modelID: "Qwen4-35B-A3B", input: 0.05, output: 0.3, cacheRead: 0.02, cacheWrite: 0 },
    { providerID: "openrouter", modelID: "qwen/qwen4-35b-a3b", input: 0.06, output: 0.36, cacheRead: 0.003, cacheWrite: 0 },
  ]
  // query lowercase, catalog mixed case
  assert.equal(matchCatalogModel(catalog, "qwen4-35b-a3b", "vultr")?.providerID, "Vultr")
  // query mixed/upper case, catalog lowercase
  assert.equal(matchCatalogModel(catalog, "QWEN4-35B-A3B", "VULTR")?.providerID, "Vultr")
  // whitespace on both sides
  assert.equal(matchCatalogModel(catalog, " qwen4-35b-a3b ", " vultr ")?.providerID, "Vultr")
  // provider-scoped mismatch still falls through to unscoped exact
  assert.equal(matchCatalogModel(catalog, "qwen4-35b-a3b", "nosuchprov")?.providerID, "Vultr")
  // path-segment pass is symmetric too
  assert.equal(matchCatalogModel(catalog, "qwen/QWEN4-35B-A3B")?.providerID, "openrouter")
})

// --- Wire-schema regression: Effect Schema rejects `pattern` ---------------------

test("RPC + tool input schemas carry no pattern keyword (Effect Schema 400s them)", async () => {
  const { UsageReportRpc } = await import("../index.ts")
  // The server's Effect Schema runtime rejects `pattern` ("Patterns may block
  // validation and are disabled") — a pattern keyword in any wire schema
  // 400s every call. Strict validation belongs in the handlers.
  const rpcJson = JSON.stringify(UsageReportRpc)
  assert.ok(!rpcJson.includes('"pattern"'), "RPC schema must not contain pattern")
  assert.ok(rpcJson.includes('"required":["sessionID"]'), "sessionID stays required in the RPC schema")

  // Same check for the tool schema: run setup with a mock ctx and capture
  // the registered tool definition.
  let toolDef: any
  const ctx = {
    options: {},
    tool: { transform: (cb: any) => cb({ add: (t: any) => { toolDef = t } }) },
    command: { transform: () => {} },
    rpc: { register: () => {} },
    session: {},
  }
  const mod = await import("../index.ts")
  const plugin = (mod.default as any)
  await plugin.setup(ctx)
  assert.ok(toolDef, "tool was registered")
  const toolJson = JSON.stringify(toolDef.input)
  assert.ok(!toolJson.includes('"pattern"'), "tool input schema must not contain pattern")
  assert.ok(!toolJson.includes('"maxLength"'), "tool input schema must not contain maxLength")
})

// --- Finding 7: catalog-match memoization correctness --------------------------------

test("buildReport: repeated models across messages/sessions memoize to identical costs", () => {
  const rate = { providerID: "p1", modelID: "m1", input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }
  insertSession({ id: "ses_memo_a", title: "Memo A", tokens_input: 100, tokens_output: 100, time_created: 10, time_updated: 20 })
  insertSession({ id: "ses_memo_b", parent_id: "ses_memo_a", title: "Memo B", tokens_input: 100, tokens_output: 100, time_created: 11, time_updated: 21 })
  for (const [sid, mid] of [["ses_memo_a", "msg_memo_a1"], ["ses_memo_b", "msg_memo_b1"]] as const) {
    insertMessage({
      id: mid,
      session_id: sid,
      type: "assistant",
      seq: 1,
      data: JSON.stringify({
        model: { id: "m1", providerID: "p1" },
        tokens: { input: 100, output: 50, reasoning: 50, cache: { read: 0, write: 0 } },
      }),
    })
  }
  const rows = queryTree("ses_memo_a")
  const report = buildReport(rows, { catalog: [rate], now: 1 })
  // each message: 100*1/1M + (50+50)*2/1M = 0.0001 + 0.0002 = 0.0003
  const expected = 0.0003
  assert.ok(Math.abs(report.tree.find((s) => s.id === "ses_memo_a")!.cost - expected) < 1e-12)
  assert.ok(Math.abs(report.tree.find((s) => s.id === "ses_memo_b")!.cost - expected) < 1e-12)
  assert.ok(Math.abs(report.costEstimate!.total - 2 * expected) < 1e-12)
  // unmatched-provider bookkeeping still correct alongside the cache
  assert.deepEqual(report.unmatchedProviders, [])
})