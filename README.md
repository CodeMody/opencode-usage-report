# opencode-usage-report

OpenCode plugin: parses session data from the OpenCode SQLite database
(read-only, via `bun:sqlite`) and computes token usage for a session **and
all its descendant subagent sessions, recursively** (arbitrary depth via
`parent_id`), rendering a detailed markdown report — session tree, totals,
per-model breakdown, and a best-effort cost estimate.

![Token Usage panel](assets/screenshot.png?v=2)
*The desktop "Token Usage" panel: per-session cards with no-cache and with-cache totals.*

## Surfaces

### `token_usage` tool

Model-callable. Input schema:

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `sessionID` | string | current session | Report on this session incl. all subagent children |
| `includeMessages` | boolean | `true` | Include the per-message detail table |

Returns the full markdown report. Never throws: failures (unknown session,
unavailable DB) come back as markdown error strings, so the tool never fails
the conversation.

### `/token-usage` command

Programmatic route for the current session. `CommandDefinition.execute` has
no return-value channel, so the report is delivered via a synthetic inbox
message (`ctx.session.synthetic`, `resume: false`): it is enqueued into the
session **transcript** without waking the agent — the TUI shows it as a
pending "Token usage report" chip and the full markdown lands in the
transcript on the session's **next prompt**. Zero model tokens. This is the
plugin's only write-like action: the plugin never writes to the *database*;
the command enqueues a synthetic message into the session log. If the
enqueue fails (e.g. the session is gone), the failure is logged server-side
(`console.error`) rather than silently swallowed. Deliberately named
`/token-usage` so it does not collide with OpenCode's built-in `/usage`
command.

Optional argument toggles the per-message detail table (off by default
here, unlike the tool):

```
/token-usage              # compact
/token-usage messages     # + per-message detail (also: detail, -m)
```

### Desktop GUI panel ("Token Usage" tab)

Experimental GUI plugin (`gui/plugin.toml`, contract `1.22`, capabilities
`server-rpc`, `network`, `server-write`) adds a **Token Usage** tab to the
session's side region in the OpenCode desktop app:

- Card layout (header, totals, one card per session, "By model" cards)
  sized for the narrow side region — no wide tables.
- Totals card headline shows both figures: `N sessions · X tokens no cache ·
  Y with cache` (no cache = input + output + reasoning; with cache adds
  cache reads and writes). Its breakdown line lists the In/Out/Reas/Cache
  buckets; per-session and per-model cards keep a trailing with-cache Total.
- Compact number formatting: exact below 10,000; `682.3K` below 1M; `31.6M` above.
- Scrollable viewport (`scrollY`) with a sticky header; **Refresh** button refetches.
- Cached report TTL 30 s; refreshes on tab focus; recent errors retried on
  focus (3 s cooldown). Errors render the real server message (selectable).

GUI plugins are auto-discovered from `~/.config/opencode/plugins/`. To
enable or reload after changes: desktop app **Settings → Extensions →
Plugins → Reload**, or restart the app.

## Install

1. Clone the plugin into OpenCode's plugins directory and install
   dependencies (pinned `@opencode/plugin` 2.7.0; `@opencode/ui` is a
   **peerDependency** — it is provided by the OpenCode host at runtime, so
   nothing extra to install for it):
   ```sh
   git clone https://github.com/CodeMody/opencode-usage-report ~/.config/opencode/plugins/opencode-usage-report
   cd ~/.config/opencode/plugins/opencode-usage-report && npm install
   ```
2. Register the server half in `~/.config/opencode/opencode.json`. Use a
   path form OpenCode documents (`./relative`, `/absolute`, or `file://`) —
   substitute `/home/<you>` with your actual home directory (the `file://`
   form avoids the substitution entirely):

   ```json
   {
     "plugins": [
       {
         "package": "/home/<you>/.config/opencode/plugins/opencode-usage-report",
         "options": {}
       }
     ]
   }
   ```

   The GUI panel is discovered automatically from the plugins directory —
   no extra entry needed (but the RPC it calls is served by the server
   half, so both are required for the panel to work).
3. Hot reload: OpenCode watches the configured plugin directory; edits to
   `index.ts`, `logic.ts` or `gui/` reload automatically (~100 ms debounce).
   If a new version fails to load, the previous one keeps running.

### Options

| Option | Default | Meaning |
|--------|---------|---------|
| `dbPath` | `$XDG_DATA_HOME/opencode/opencode.db`, else `~/.local/share/opencode/opencode.db` | OpenCode SQLite database (opened READ-ONLY). Must be an absolute path or start with `~/`; relative/empty values are rejected. |

## Trust model

The plugin reads the **local session database read-only**, and the
`token_usage` tool accepts any valid `sessionID` (strictly validated:
`ses_` + alphanumerics, max 40 chars) — so anyone who can call the tool in
a session can see token usage for **any session on that machine**. That is
inherent to local reporting plugins (the cross-session view is the feature:
subagent trees). The same applies to the `report` RPC. Consequences:

- Do **not** expose the RPC (`POST /api/rpc/opencode-usage-report/report`)
  to untrusted networks; it is intended for the local desktop GUI panel.
- Session IDs are validated before reaching the database, and DB-derived
  strings (titles, agents, model ids) are escaped before markdown rendering,
  so hostile session titles cannot inject markdown structure.

## Report anatomy

1. **Header** — `# Token Usage — <root title> (<session id>)` plus root
   agent / model / duration / session-count line.
2. **Session tree table** — one row per session (depth-first level order:
   grouped by depth, then creation time; the table and the GUI indent by
   depth): Depth | Session | Agent | Model | Msgs | Input | Output |
   Reasoning | Cache R | Cache W | Total. Per-session tokens are the
   `session_v2` aggregates (authoritative — they include deleted messages).
3. **Totals** — session + children sums: one bullet per bucket (Input,
   Output, Reasoning, Cache read, Cache write) plus two headline figures:
   **Total (no cache)** = input + output + reasoning, and **Total (with
   cache)** = those plus cache reads and writes. When the per-message detail
   sum differs from the aggregates, a footnote reports how many tokens come
   from deleted messages (detail only sees surviving rows).
4. **Model breakdown** — per MESSAGE-level model (the model can change
   mid-session): Provider/Model | Variant | Sessions | Messages | tokens.
5. **Cost estimate (best-effort)** — rates decoded from the local models.dev
   catalog (`kv` row `models-dev:v11:catalog`, base64+gzip, decompressed
   payload capped at 32 MB), matched across providers by model id
   (provider-scoped exact first, then unscoped exact, last path segment,
   trailing `-<n>k` context-suffix stripping; case/whitespace-normalized on
   both sides), USD per 1M tokens. **Reasoning tokens bill at the OUTPUT
   rate** (models.dev convention: reasoning is generated tokens). Providers
   absent from the catalog (e.g. local ones like `basalt`) get
   `No pricing data for provider '<p>' — tokens only.` Cost never fails the
   report.
6. **Per-message detail** (when requested) — grouped under per-session
   sub-headers: Seq | Type | Model | tokens. Only `assistant` and
   `compaction` messages carry tokens; error messages are excluded.

## Architecture

```
opencode-usage-report/
├── index.ts          # Plugin.define wiring: read-only db connection,
│                     #   token_usage tool, /token-usage command, RPC
├── logic.ts          # pure core: TREE_SQL (recursive CTE), buildReport,
│                     #   renderMarkdown, catalog decode/match, resolveDbPath
├── bun-sqlite.d.ts   # minimal bun:sqlite typings shim (no published @types)
├── gui/              # plugin.toml (manifest, contract 1.22) + init.ts
│                     #   (desktop panel: "Token Usage" tab)
└── tests/            # node --test suites (fixture DB + pure logic)
```

### RPC wire contract

`Rpc.define` id `opencode-usage-report`, method `report`:

- Input: `{ sessionID: string; includeMessages?: boolean }` — `sessionID`
  is REQUIRED and must match `^ses_[A-Za-z0-9]+$` (max 40 chars); anything
  else is rejected with `invalid_request`. `includeMessages` is strictly
  boolean (only an explicit `true` enables the detail list).
- Output (fixed shape):

  ```ts
  {
    root: SessionUsage
    tree: SessionUsage[]        // depth-first level order (grouped by depth,
                                //   then creation time); includes root at depth 0
    totals: TokenTotals         // sum of session_v2 aggregates over the tree
    perModel: ModelUsage[]      // message-level models
    messages: MessageUsage[]    // [] unless includeMessages === true
    generatedAt: number         // epoch ms
  }
  ```

  `TokenTotals = { input, output, reasoning, cacheRead, cacheWrite }`
- Declared errors: `invalid_request` (missing sessionID),
  `session_not_found`.

HTTP form:

```
POST /api/rpc/opencode-usage-report/report
{ "input": { "sessionID": "ses_...", "includeMessages": true } }
→ { "output": { ...UsageReport } }
```

The body MUST be wrapped as `{"input": {...}}`; raw curl additionally needs
HTTP basic auth (user `opencode` + the service password). The GUI panel
calls it via `Server.RequestAsync("POST", ...)` with the wrapped body — not
`Server.RpcAsync`, whose serialization does not produce the wrapped shape
(HTTP 400 `rpc.invalid_input`).

## Data source notes

- `session_v2.tokens_*` aggregates are the authoritative per-session totals;
  they include deleted messages. Per-message sums only see surviving rows.
- `session_message.data.tokens` exists only on `assistant` and `compaction`
  messages; error messages (`finish: "error"`) have no tokens field and are
  filtered out by the query's `IS NOT NULL` condition.
- The database is opened READ-ONLY (`bun:sqlite`, live WAL database) once at
  setup and closed on cleanup; the plugin never writes to the **database**.
  The only write-like action is `/token-usage` enqueuing a synthetic inbox
  message into the session transcript (zero model tokens, delivered on the
  next prompt — see above).
- Tests build temp fixture DBs with `node:sqlite` — the real database is
  never touched.

## Testing

```sh
npm test   # node --test tests/*.test.ts
```

- `tests/fixture.test.ts` — temp SQLite DB with a known 3-level tree (root +
  2 children + 1 grandchild): the real `TREE_SQL`, exact totals,
  deleted-messages footnote, per-model breakdown, cross-provider cost match,
  wire shape, and rendered markdown content.
- `tests/edge.test.ts` — childless sessions, error messages without tokens,
  compaction-only sessions, negative-delta footnote phrasing, no-catalog
  tokens-only report, plus pure helper units (token/duration formatting,
  `resolveDbPath`, catalog decode/flatten/match, cost math, wire stripping).
- `tests/hardening.test.ts` — security regressions: hostile-string markdown
  injection (titles/agents/models with pipes, newlines, headings, backticks,
  `javascript:` links, control chars), cyclic `parent_id` graphs (A→B→A
  terminates via the depth-capped CTE), malformed JSON in `session.model` /
  `session_message.data` plus message-type filtering, sessionID validation,
  `/token-usage` arg parsing (`-m`), dbPath validation, catalog gzip-bomb
  cap, symmetric model matcher, reasoning-at-output-rate cost, and catalog
  match memoization.

## Troubleshooting

- **Panel capability errors** — the panel needs `server-write` (its POST
  goes through `Server.RequestAsync`). Check `gui/plugin.toml` capabilities
  and reload the plugin (Settings → Extensions → Plugins → Reload).
- **"No usage data"** — not an error: the RPC succeeded and the session tree
  genuinely carries no token data (e.g. no assistant messages yet).
- **"Session ... was not found"** — the session may have been deleted, or
  `dbPath` points at the wrong database.
- **Changes not applying** — server-side edits hot-reload from the watched
  plugin directory; for the desktop panel use Settings → Extensions →
  Plugins → Reload, or restart the app.
- **`/token-usage` vs `/usage`** — `/usage` is OpenCode's built-in command;
  `/token-usage` is this plugin's report (session + subagent tree, zero tokens).