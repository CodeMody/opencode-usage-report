// ---------------------------------------------------------------------------
// opencode-usage-report — server wiring (Plugin.define).
//
// Parses OpenCode session data (SQLite, READ-ONLY) and computes token usage
// for a session AND all its descendant (subagent) sessions recursively.
// Pure logic lives in logic.ts; this file only does:
//   - dbPath resolution + read-only bun:sqlite connection (closed on cleanup)
//   - running the recursive-CTE tree query
//   - registering the `token_usage` tool, the `token-usage` command, and the
//     `report` RPC (id "opencode-usage-report") for the GUI panel
//
// Error policy: nothing here ever throws out of a tool/command execute —
// failures come back as markdown error strings. The RPC uses declared errors
// (invalid_request / session_not_found) via context.error.
//
// API shapes verified against @opencode/plugin 2.7.0 typings:
//   - ctx.tool.transform(editor => editor.add({ name, description, input,
//     options: { codemode: false }, execute(input, context) -> { content } }))
//   - ctx.command.transform: CommandDefinition.execute receives
//     { sessionID, prompt: { text, files? }, delivery } and returns Promise<void>
//     — there is no return-value channel, so output is delivered via
//     ctx.session.synthetic({ ..., resume: false }): the synthetic message is
//     enqueued into the session's inbox (appended to the session message log)
//     WITHOUT starting the agent, so /token-usage shows the report at zero
//     model tokens. The plugin never writes to the DATABASE; the only write
//     is this transcript enqueue. Synthetic delivery failures cannot be
//     returned to the user (no channel) — they are logged server-side via
//     console.error (the plugin context exposes no logger).
//   - ctx.rpc.register(Rpc.define({ id, methods, events }), handlers); the GUI
//     calls it by id: Server.RpcAsync("opencode-usage-report", "report", input)
//     == POST /api/rpc/opencode-usage-report/report.
// ---------------------------------------------------------------------------

import { Plugin, Rpc } from "@opencode/plugin"
import {
  buildReport,
  renderMarkdown,
  decodeCatalog,
  flattenCatalog,
  resolveDbPath,
  toWireReport,
  SessionNotFoundError,
  TREE_SQL,
  isValidSessionID,
  commandWantsDetail,
  type CatalogModel,
  type QueryRow,
  type UsageReport,
} from "./logic.ts"

interface PluginOptions {
  /** Override the OpenCode SQLite database path. */
  dbPath?: string
}

// bun:sqlite typings are not published; the runtime is Bun (the OpenCode
// server is a Bun-compiled binary). Declared in bun-sqlite.d.ts.
type SqlDatabase = import("bun:sqlite").Database

// --- RPC contract (fixed wire format — the GUI panel codes against it) ------

const TOKENS_SCHEMA = {
  type: "object",
  properties: {
    input: { type: "number" },
    output: { type: "number" },
    reasoning: { type: "number" },
    cacheRead: { type: "number" },
    cacheWrite: { type: "number" },
  },
  required: ["input", "output", "reasoning", "cacheRead", "cacheWrite"],
} as const

const MODEL_REF_SCHEMA = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    id: { type: "string" },
    variant: { type: "string" },
  },
  required: ["providerID", "id"],
} as const

const SESSION_USAGE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    parentID: { type: "string" },
    title: { type: "string" },
    agent: { type: "string" },
    model: MODEL_REF_SCHEMA,
    depth: { type: "number" },
    tokens: TOKENS_SCHEMA,
    cost: { type: "number" },
    messageCount: { type: "number" },
    timeCreated: { type: "number" },
    timeUpdated: { type: "number" },
  },
  required: ["id", "depth", "tokens", "cost", "messageCount", "timeCreated", "timeUpdated"],
} as const

const MESSAGE_USAGE_SCHEMA = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    messageID: { type: "string" },
    seq: { type: "number" },
    type: { type: "string" },
    agent: { type: "string" },
    model: MODEL_REF_SCHEMA,
    tokens: TOKENS_SCHEMA,
    timeCreated: { type: "number" },
  },
  required: ["sessionID", "messageID", "seq", "type", "model", "tokens", "timeCreated"],
} as const

const MODEL_USAGE_SCHEMA = {
  type: "object",
  properties: {
    providerID: { type: "string" },
    modelID: { type: "string" },
    variant: { type: "string" },
    sessions: { type: "number" },
    messages: { type: "number" },
    tokens: TOKENS_SCHEMA,
  },
  required: ["providerID", "modelID", "sessions", "messages", "tokens"],
} as const

export const UsageReportRpc = Rpc.define({
  id: "opencode-usage-report",
  methods: {
    report: {
      input: {
        type: "object",
        properties: {
          // NOTE: no `pattern`/`maxLength` keywords here — the server's
          // Effect Schema runtime rejects them ("Patterns may block
          // validation and are disabled"), which 400s every call. Strict
          // sessionID validation lives in the handler (isValidSessionID).
          sessionID: { type: "string" },
          includeMessages: { type: "boolean" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          root: SESSION_USAGE_SCHEMA,
          tree: { type: "array", items: SESSION_USAGE_SCHEMA },
          totals: TOKENS_SCHEMA,
          perModel: { type: "array", items: MODEL_USAGE_SCHEMA },
          messages: { type: "array", items: MESSAGE_USAGE_SCHEMA },
          generatedAt: { type: "number" },
        },
        required: ["root", "tree", "totals", "perModel", "messages", "generatedAt"],
      },
      errors: {
        invalid_request: {
          type: "object",
          properties: { message: { type: "string" } },
          required: ["message"],
        },
        session_not_found: {
          type: "object",
          properties: { sessionID: { type: "string" } },
          required: ["sessionID"],
        },
      },
    },
  },
  events: {},
})

// --- Plugin ------------------------------------------------------------------

const TOOL_DESCRIPTION =
  "Report token usage (and best-effort cost) for a session and ALL its subagent " +
  "children, recursively, parsed from the OpenCode session database. Returns a " +
  "fully detailed markdown report: session tree with per-session aggregates, " +
  "totals (with a deleted-messages footnote when aggregates and surviving " +
  "messages disagree), a per-model breakdown from message-level models, a " +
  "best-effort cost estimate, and an optional per-message detail table. " +
  "Read-only; never fails the conversation."

export default Plugin.define({
  id: "opencode-usage-report",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as PluginOptions

    // Read-only connection to the live (WAL) database. Opened once at setup;
    // closed in the cleanup returned below. A failure here (invalid dbPath
    // option, missing file, permissions) degrades every call to a friendly
    // GENERIC markdown error instead of killing the plugin; details (path,
    // sqlite message) go to the server log only.
    let db: SqlDatabase | null = null
    let dbError: string | undefined
    let dbPath = ""
    try {
      dbPath = resolveDbPath(options, process.env)
    } catch (err) {
      console.error("[opencode-usage-report] invalid dbPath option:", (err as Error).message)
      dbError = "Invalid dbPath option: must be an absolute path or start with ~/"
    }
    if (dbPath) {
      try {
        const { Database } = await import("bun:sqlite")
        db = new Database(dbPath, { readonly: true })
      } catch (err) {
        console.error(`[opencode-usage-report] could not open database at ${dbPath}:`, (err as Error).message)
        dbError ??= "Could not open the OpenCode usage database (check the dbPath option)."
      }
    }

    // models.dev catalog cache (kv row 'models-dev:v11:catalog'). The catalog
    // refreshes over time; the digest check keeps decoding cheap. Cost is
    // best-effort: any failure yields undefined -> tokens-only report.
    let catalogCache: { digest: string; models: CatalogModel[] } | undefined
    function loadCatalog(): CatalogModel[] | undefined {
      if (!db) return undefined
      try {
        const row = db
          .query("SELECT value FROM kv WHERE key = 'models-dev:v11:catalog'")
          .get() as { value?: string } | null
        if (!row?.value) return undefined
        const outer = JSON.parse(row.value) as { digest?: string }
        if (catalogCache && outer.digest === catalogCache.digest) return catalogCache.models
        const file = decodeCatalog(row.value)
        const models = flattenCatalog(file)
        catalogCache = { digest: outer.digest ?? "", models }
        return models
      } catch {
        return undefined // never fail the report over cost
      }
    }

    function buildFor(sessionID: string, includeMessages: boolean): UsageReport {
      if (!db) throw new Error(dbError ?? "usage database unavailable")
      const rows = db.query(TREE_SQL).all({ root: sessionID }) as QueryRow[]
      if (!rows || rows.length === 0) throw new SessionNotFoundError(sessionID)
      return buildReport(rows, { catalog: loadCatalog(), includeMessages })
    }

    function renderFor(sessionID: string, includeMessages: boolean): string {
      return renderMarkdown(buildFor(sessionID, includeMessages))
    }

    // --- Tool ---------------------------------------------------------------
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "token_usage",
        description: TOOL_DESCRIPTION,
        input: {
          type: "object",
          properties: {
            // No `pattern`/`maxLength` keywords: same Effect Schema runtime
            // constraint as the RPC schema — strict validation happens in
            // execute() via isValidSessionID.
            sessionID: {
              type: "string",
              description:
                "Session to report on (format: ses_ followed by alphanumeric characters, " +
                "max 40 chars), including all its subagent children recursively. " +
                "Defaults to the current session.",
            },
            includeMessages: {
              type: "boolean",
              description: "Include the per-message detail table (default true).",
            },
          },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          try {
            const sessionID = input?.sessionID || context.sessionID
            if (!isValidSessionID(sessionID)) {
              return {
                content: `Invalid sessionID: expected "ses_" followed by alphanumeric characters ` +
                  `(max ${40} chars).`,
              }
            }
            const includeMessages = input?.includeMessages === false ? false : true
            return { content: renderFor(sessionID, includeMessages) }
          } catch (err) {
            // Never throw out of execute: surface failures as markdown.
            // Details go to the server log; the user sees generic text.
            if (err instanceof SessionNotFoundError) {
              return {
                content: `Session ${err.sessionID} was not found in the OpenCode usage ` +
                  `database. It may have been deleted, or the dbPath option points at the ` +
                  `wrong database.`,
              }
            }
            console.error("[opencode-usage-report] token_usage tool failed:", err)
            return { content: `Token usage report failed: ${(err as Error).message}` }
          }
        },
      })
    })

    // --- Command (/token-usage) -----------------------------------------------
    // Programmatic route: CommandDefinition.execute has no return-value
    // channel, so the report goes through ctx.session.synthetic. Empirically
    // (v2.7.0): resume:false enqueues the report into the session inbox
    // WITHOUT waking execution — the TUI shows it as a pending "Token usage
    // report" chip and the full markdown is delivered into the transcript on
    // the session's next prompt (delivery: steer). Zero model tokens. Note:
    // this enqueues into the session TRANSCRIPT (message log); the plugin
    // still never writes to the database.
    // (resume:true/undefined would deliver immediately but wakes the agent,
    // which answers the report with a model call — rejected.)
    // Optional prompt arguments: "messages", "detail" or "-m" toggles
    // includeMessages on (off is the default here, unlike the tool, to keep
    // the command output compact).
    await ctx.command.transform((editor) => {
      editor.add({
        name: "token-usage",
        description: "Show token usage for the current session and all its subagent children",
        execute: async ({ sessionID, prompt }) => {
          const text = prompt?.text ?? ""
          const includeMessages = commandWantsDetail(text)
          if (!isValidSessionID(sessionID)) {
            // Host-provided id should always be valid; if it is not, there is
            // no safe session to report on. No return channel -> server log.
            console.error(`[opencode-usage-report] /token-usage: invalid sessionID (${typeof sessionID})`)
            return
          }
          let content: string
          try {
            content = renderFor(sessionID, includeMessages)
          } catch (err) {
            content =
              err instanceof SessionNotFoundError
                ? `Session ${err.sessionID} was not found in the OpenCode usage database.`
                : `Token usage report failed: ${(err as Error).message}`
          }
          try {
            await ctx.session.synthetic({
              sessionID,
              text: content,
              description: "Token usage report",
              resume: false,
            })
          } catch (err) {
            // The session may be gone or the enqueue may have failed. There is
            // no return channel from a command — surface the failure in the
            // server log instead of swallowing it silently.
            console.error("[opencode-usage-report] /token-usage: failed to enqueue synthetic report:", err)
          }
        },
      })
    })

    // --- RPC (GUI panel) ------------------------------------------------------
    // Wire: POST /api/rpc/opencode-usage-report/report  with
    // { sessionID: string; includeMessages?: boolean } -> fixed UsageReport
    // shape (see UsageReportRpc). GUI: Server.RpcAsync("opencode-usage-report",
    // "report", input).
    await ctx.rpc.register(UsageReportRpc, {
      report: async (input, context) => {
        if (!input?.sessionID) {
          return context.error("invalid_request", "sessionID is required", {
            message: "sessionID is required",
          })
        }
        if (!isValidSessionID(input.sessionID)) {
          return context.error("invalid_request", "sessionID must match ^ses_[A-Za-z0-9]+$ (max 40 chars)", {
            message: "sessionID must match ^ses_[A-Za-z0-9]+$ (max 40 chars)",
          })
        }
        try {
          // Strict boolean: only an explicit true enables the detail list.
          const report = buildFor(input.sessionID, input.includeMessages === true)
          return toWireReport(report)
        } catch (err) {
          if (err instanceof SessionNotFoundError) {
            return context.error("session_not_found", err.message, { sessionID: err.sessionID })
          }
          throw err // -> rpc.internal with the message
        }
      },
    })

    // Cleanup: close the read-only connection.
    return () => {
      try {
        db?.close()
      } catch {
        // already closed / never opened
      }
      db = null
    }
  },
})
