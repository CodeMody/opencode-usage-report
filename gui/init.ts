// OpenCode Usage Report — GUI half (experimental desktop panel).
//
// Shows token usage for the routed desktop session and its subagent children
// as a "Token Usage" tab in the session's side region.
//
// Transport (deliberately NOT Server.RpcAsync):
//
//   Server.RequestAsync("POST", "/api/rpc/opencode-usage-report/report",
//     { input: { sessionID: <current session id>, includeMessages: false } })
//
// Why: the server log shows Server.RpcAsync("opencode-usage-report", "report",
// input) reaching the server as HTTP 400 {"_tag":"RpcError",
// "type":"rpc.invalid_input","message":"Expected object"} — the RPC endpoint
// requires the body wrapped as {"input": {...}}, and RpcAsync's serialization
// does not produce that shape in this runtime. A raw POST of the unwrapped
// input reproduces the same 400, while {"input": {...}} returns 200.
// RequestAsync is the transport mission-control proves works in the desktop
// app, and the wrapped body matches the verified curl wire format exactly.
//
// Response wire format: {"output": {...UsageReport}} — unwrapped defensively
// below (res.json.output ?? res.json). Errors are never swallowed: any
// non-2xx, thrown request, or unexpected shape renders the real message in a
// status-danger note; "No usage data" appears only for a valid report whose
// tree genuinely has no token data.
//
// Layout: the side region is narrow (~400-500 pt), so the panel is CARD-based,
// never a wide table. Every line is ONE ui.text with a single joined string
// (multiple sibling text nodes in a row overlapped in the old build), long
// titles wrap instead of ellipsizing, and numbers are compact (682,294 ->
// "682.3K", 31,592,350 -> "31.6M").

import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

// ---- RPC contract shapes (fixed; do not drift from the server sibling) ----

interface TokenTotals {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
}

interface SessionModelRef {
    providerID: string;
    id: string;
    variant?: string;
}

interface SessionUsage {
    id: string;
    parentID?: string;
    title?: string;
    agent?: string;
    model?: SessionModelRef;
    depth: number;
    tokens: TokenTotals;
    cost: number;
    messageCount: number;
    timeCreated: number;
    timeUpdated: number;
}

interface ModelUsage {
    providerID: string;
    modelID: string;
    variant?: string;
    sessions: number;
    messages: number;
    tokens: TokenTotals;
}

interface UsageReport {
    root: SessionUsage;
    tree: SessionUsage[]; // depth-first level order (grouped by depth, then creation time), includes root at depth 0
    totals: TokenTotals;
    perModel: ModelUsage[];
    messages: unknown[]; // empty: we pass includeMessages: false
    generatedAt: number;
}

type PanelTag = "idle" | "loading" | "ready" | "error";

interface PanelState {
    tag: PanelTag;
    sessionId: string;
    attempt: number; // increments per load; late responses are dropped
    report: UsageReport | null;
    error: string;
    fetchedAt: number; // last successful load (0 = never)
    settledAt: number; // last load completion, success or error (0 = never)
}

// ---- small helpers ----

function num(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Compact number formatting for the narrow panel:
 *  < 10,000 -> exact with thousands separators ("9,999", "51")
 *  < 1,000,000 -> one-decimal K ("682.3K", "130.6K"; trailing ".0" dropped)
 *  else -> one-decimal M ("31.6M"); a K that rounds to 1000 promotes to M. */
function fmt(value: unknown): string {
    const n = Math.round(num(value));
    const abs = Math.abs(n);
    if (abs < 10_000) return n.toLocaleString("en-US");
    if (abs < 1_000_000) {
        const k = n / 1_000;
        if (Math.abs(k) >= 999.95) return `${(n / 1_000_000).toFixed(1)}M`;
        const s = k.toFixed(1);
        return `${s.endsWith(".0") ? s.slice(0, -2) : s}K`;
    }
    return `${(n / 1_000_000).toFixed(1)}M`;
}

function totalOf(tokens: TokenTotals | undefined | null): number {
    if (!tokens) return 0;
    return num(tokens.input) + num(tokens.output) + num(tokens.reasoning) + num(tokens.cacheRead) + num(tokens.cacheWrite);
}

function cacheOf(tokens: TokenTotals | undefined | null): number {
    if (!tokens) return 0;
    return num(tokens.cacheRead) + num(tokens.cacheWrite);
}

/** Total tokens WITHOUT cache: input + output + reasoning. */
function noCacheOf(tokens: TokenTotals | undefined | null): number {
    if (!tokens) return 0;
    return num(tokens.input) + num(tokens.output) + num(tokens.reasoning);
}

function isZeroTotals(tokens: TokenTotals | undefined | null): boolean {
    if (!tokens) return true;
    return totalOf(tokens) === 0;
}

function sessionLabel(session: SessionUsage): string {
    const title = typeof session.title === "string" ? session.title.trim() : "";
    return title !== "" ? title : session.id;
}

function modelLabel(model: SessionModelRef | undefined | null): string {
    if (!model || typeof model.providerID !== "string" || typeof model.id !== "string") return "—";
    const base = `${model.providerID}/${model.id}`;
    return typeof model.variant === "string" && model.variant !== "" ? `${base}:${model.variant}` : base;
}

function perModelLabel(model: ModelUsage): string {
    if (typeof model.providerID !== "string" || typeof model.modelID !== "string") return "—";
    const base = `${model.providerID}/${model.modelID}`;
    return typeof model.variant === "string" && model.variant !== "" ? `${base}:${model.variant}` : base;
}

function reportIsEmpty(report: UsageReport): boolean {
    const tree = Array.isArray(report.tree) ? report.tree : [];
    if (tree.length > 1) return false;
    return isZeroTotals(report.totals);
}

function plural(count: unknown, word: string): string {
    return `${fmt(count)} ${word}${Math.round(num(count)) === 1 ? "" : "s"}`;
}

/** "In 113.1K · Out 17.6K · Reas 26.9K · Cache 3.6M · Total 3.8M" — zero
 *  buckets are dropped so short sessions stay on one line. Pure: previewable.
 *  includeTotal=false drops the trailing "Total" (the totals-card headline
 *  already carries both figures). */
function tokenStatsLine(tokens: TokenTotals | undefined | null, includeTotal = true): string {
    const parts: string[] = [];
    if (num(tokens && tokens.input) !== 0) parts.push(`In ${fmt(tokens && tokens.input)}`);
    if (num(tokens && tokens.output) !== 0) parts.push(`Out ${fmt(tokens && tokens.output)}`);
    if (num(tokens && tokens.reasoning) !== 0) parts.push(`Reas ${fmt(tokens && tokens.reasoning)}`);
    if (cacheOf(tokens) !== 0) parts.push(`Cache ${fmt(cacheOf(tokens))}`);
    if (includeTotal) parts.push(`Total ${fmt(totalOf(tokens))}`);
    return parts.join(" · ");
}

/** Session card lines: [title, meta, stats]. Pure: previewable. */
function sessionCardLines(session: SessionUsage): string[] {
    const depth = Math.max(0, num(session.depth));
    const indent = depth === 0 ? "" : `${"    ".repeat(depth)}└ `;
    const title = `${indent}${sessionLabel(session)}`;
    const agent = typeof session.agent === "string" ? session.agent.trim() : "";
    const meta = agent !== "" ? `${agent} · ${plural(session.messageCount, "msg")}` : plural(session.messageCount, "msg");
    return [title, meta, tokenStatsLine(session.tokens)];
}

/** By-model card lines: [label, meta, stats]. Pure: previewable. */
function modelCardLines(model: ModelUsage): string[] {
    const meta = `${plural(model.sessions, "session")} · ${plural(model.messages, "msg")}`;
    return [perModelLabel(model), meta, tokenStatsLine(model.tokens)];
}

/** Totals card lines: [headline, breakdown]. Pure: previewable.
 *  Headline carries BOTH figures (no-cache and with-cache), so the breakdown
 *  line drops its trailing Total. */
function totalsLines(report: UsageReport): [string, string] {
    const tree = Array.isArray(report.tree) ? report.tree : [];
    const totals = report.totals;
    const headline =
        `${tree.length} session${tree.length === 1 ? "" : "s"} · ` +
        `${fmt(noCacheOf(totals))} tokens no cache · ${fmt(totalOf(totals))} with cache`;
    const breakdown = tokenStatsLine(totals, false);
    return [headline, breakdown];
}

function snippet(text: string, max: number): string {
    const trimmed = text.trim();
    return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** Turns a response body into a readable error: prefers the RPC error frame
 *  ({"_tag":"RpcError","type":...,"message":...}), falls back to raw text. */
function errorFromText(text: unknown): string {
    const raw = typeof text === "string" ? text.trim() : "";
    if (raw === "") return "";
    try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") {
            const message = typeof parsed.message === "string" ? parsed.message : "";
            const type = typeof parsed.type === "string" ? parsed.type : "";
            if (type !== "" && message !== "") return `${type}: ${message}`;
            if (message !== "") return message;
            if (type !== "") return type;
        }
    } catch {
        /* not JSON — fall through to the raw text */
    }
    return raw;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

const TOKEN_FIELDS = ["input", "output", "reasoning", "cacheRead", "cacheWrite"] as const;

/** A TokenTotals-shaped object: every bucket present and finite. */
function isNumericTokenTotals(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const tokens = value as Record<string, unknown>;
    return TOKEN_FIELDS.every((field) => isFiniteNumber(tokens[field]));
}

/** A SessionUsage-shaped object: the fields the panel renders (id, depth,
 *  tokens) must have the right type; optional rendered fields (title, agent,
 *  messageCount) must too WHEN present. */
function isSessionEntry(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const session = value as Record<string, unknown>;
    if (typeof session.id !== "string" || session.id === "") return false;
    if (!isFiniteNumber(session.depth)) return false;
    if (!isNumericTokenTotals(session.tokens)) return false;
    if (session.title !== undefined && typeof session.title !== "string") return false;
    if (session.agent !== undefined && typeof session.agent !== "string") return false;
    if (session.messageCount !== undefined && !isFiniteNumber(session.messageCount)) return false;
    return true;
}

/** A ModelUsage-shaped object: labels are strings, tokens numeric. */
function isModelEntry(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const model = value as Record<string, unknown>;
    if (typeof model.providerID !== "string" || typeof model.modelID !== "string") return false;
    if (!isNumericTokenTotals(model.tokens)) return false;
    if (model.sessions !== undefined && !isFiniteNumber(model.sessions)) return false;
    if (model.messages !== undefined && !isFiniteNumber(model.messages)) return false;
    return true;
}

/** Unwraps the server's {"output": {...report}} envelope (verified via curl),
 *  accepting a bare report too. Validates EVERY field the panel renders —
 *  tree/root entries (id, depth, numeric tokens), totals, and per-model rows —
 *  so a malformed or hostile body is rejected (null) and surfaces through the
 *  existing error display instead of half-rendering. */
function extractReport(body: unknown): UsageReport | null {
    if (!body || typeof body !== "object") return null;
    const outer = body as Record<string, unknown>;
    const inner = outer.output;
    const candidate = (inner && typeof inner === "object" ? inner : outer) as Record<string, unknown>;
    if (!Array.isArray(candidate.tree)) return null;
    if (!candidate.root || typeof candidate.root !== "object") return null;
    if (!isSessionEntry(candidate.root)) return null;
    if (!candidate.tree.every(isSessionEntry)) return null;
    if (!isNumericTokenTotals(candidate.totals)) return null;
    if (!Array.isArray(candidate.perModel) || !candidate.perModel.every(isModelEntry)) return null;
    return candidate as unknown as UsageReport;
}

/** Pure staleness predicate (testable invariant): a response may be applied
 *  ONLY while BOTH the attempt counter AND the session id still match the
 *  panel state. Every load bumps the attempt, so a late response for an old
 *  session is dropped even when the session has already switched (and even
 *  when a rapid A->B->A switch has moved the state back to A — the old A
 *  response carries a lower attempt than the load the switch started). */
function responseIsStale(state: PanelState, sessionId: string, attempt: number): boolean {
    return state.attempt !== attempt || state.sessionId !== sessionId;
}

// Absurdly large bodies are rejected before rendering: a real usage report
// (even for a huge session tree) is far below this.
const MAX_RESPONSE_TEXT = 5 * 1024 * 1024;

// A cached report older than this is refetched on the next render/focus.
const REPORT_TTL_MS = 30_000;
// An errored panel is retried on tab focus after this long (never mid-render,
// so a failing server cannot be hammered in a redraw loop).
const ERROR_RETRY_MS = 3_000;

export default plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const changed = ctx.CreateSignal();

    // One state object with an attempt counter so a late response can never
    // overwrite a newer one (docs: modal dialog pattern).
    let state: PanelState = {
        tag: "idle",
        sessionId: "",
        attempt: 0,
        report: null,
        error: "",
        fetchedAt: 0,
        settledAt: 0,
    };

    // Sessions with a request in flight, mapped to the attempt that request
    // carries (mission-control's pending-guard idiom): render storms and
    // onFocus cannot stack duplicate loads. The guard only applies while the
    // state already belongs to the SAME session — a session switch must never
    // be swallowed by an in-flight request for another (or an older attempt
    // of the same) session; load() invalidates those via the attempt counter.
    const pending = new Map<string, number>();

    // Session id: props.sessionId from the panel render props (the routed
    // session), falling back to Sessions.Routed() like mission-control does.
    function currentSessionId(props: { sessionId?: string } | undefined | null): string {
        if (props && typeof props.sessionId === "string" && props.sessionId !== "") return props.sessionId;
        try {
            if (typeof Sessions.Routed === "function") {
                const routed = Sessions.Routed();
                if (routed && typeof routed.id === "string" && routed.id !== "") return routed.id;
            }
        } catch {
            /* no routed session */
        }
        return "";
    }

    function fail(sessionId: string, attempt: number, error: string): void {
        // A failed load must never leave the previous session's report on
        // screen: keep it only when the state still belongs to this session.
        const keepReport = state.sessionId === sessionId ? state.report : null;
        state = { ...state, tag: "error", sessionId, attempt, report: keepReport, error, settledAt: Date.now() };
        changed.Fire();
    }

    function load(sessionId: string): void {
        if (sessionId === "") return;
        // A session switch (state.sessionId differs) must NOT be swallowed by
        // the pending guard: rapid A->B->A leaves A's old request in flight,
        // and its response is stale by definition — the attempt bump below
        // invalidates it, and responseIsStale drops it on arrival. Only
        // same-session duplicates (render storms, focus) are blocked.
        const sessionChanged = state.sessionId !== sessionId;
        if (!sessionChanged && pending.has(sessionId)) return;
        const attempt = state.attempt + 1;
        if (typeof Server.RequestAsync !== "function") {
            fail(sessionId, attempt, "Server.RequestAsync is not available in this runtime");
            return;
        }
        if (!Server.IsLive()) {
            fail(sessionId, attempt, "Server offline — the window has no live server connection");
            return;
        }
        pending.set(sessionId, attempt);
        // A session switch must not show the previous session's report.
        const keepReport = sessionChanged ? null : state.report;
        state = { ...state, tag: "loading", sessionId, attempt, report: keepReport, error: "", settledAt: Date.now() };
        changed.Fire();
        task.spawn(async () => {
            try {
                const res = await Server.RequestAsync<unknown>(
                    "POST",
                    "/api/rpc/opencode-usage-report/report",
                    { input: { sessionID: sessionId, includeMessages: false } },
                );
                // Apply ONLY while BOTH the attempt counter and the session id
                // still match: a late response for an old session can never
                // overwrite — or render under — a newer session.
                if (responseIsStale(state, sessionId, attempt)) return;
                if (!res.ok) {
                    const detail = errorFromText(res.error !== "" && res.error !== undefined ? res.error : res.text);
                    fail(sessionId, attempt, detail !== "" ? `Usage report failed (HTTP ${res.status}) — ${detail}` : `Usage report failed (HTTP ${res.status})`);
                    return;
                }
                const text = typeof res.text === "string" ? res.text : "";
                if (text.length > MAX_RESPONSE_TEXT) {
                    fail(sessionId, attempt, `Usage report response is too large (${text.length} bytes, limit ${MAX_RESPONSE_TEXT}) — refusing to render`);
                    return;
                }
                const report = extractReport(res.json);
                if (report === null) {
                    fail(sessionId, attempt, `Unexpected response from the usage report RPC — ${snippet(typeof res.text === "string" ? res.text : JSON.stringify(res.json ?? ""), 240) || "(empty body)"}`);
                    return;
                }
                state = { ...state, tag: "ready", sessionId, attempt, report, error: "", fetchedAt: Date.now(), settledAt: Date.now() };
            } catch (err) {
                if (responseIsStale(state, sessionId, attempt)) return;
                fail(sessionId, attempt, err instanceof Error ? err.message : String(err));
                return;
            } finally {
                // Only drop the pending entry when it is still THIS request's
                // (a newer load for the same session replaced it).
                if (pending.get(sessionId) === attempt) pending.delete(sessionId);
                // Fire in finally: even a dropped/stale response must trigger
                // a re-render, otherwise the panel can stay stuck on
                // "Loading usage…" after a rapid A->B->A switch.
                changed.Fire();
            }
        });
    }

    /** Loads when the panel must be (re)fetched: session change, first draw,
     *  a stale report, or — on tab focus only — a recent error. The session
     *  change is checked BEFORE the pending guard: an in-flight request must
     *  never block the switch away from (or back to) a session. */
    function ensureFresh(sessionId: string, allowErrorRetry: boolean): void {
        if (sessionId === "") return;
        if (state.sessionId !== sessionId || state.tag === "idle") {
            load(sessionId);
            return;
        }
        if (pending.has(sessionId)) return;
        const now = Date.now();
        if (allowErrorRetry && state.tag === "error" && now - state.settledAt > ERROR_RETRY_MS) {
            load(sessionId);
            return;
        }
        if (state.report !== null && now - state.fetchedAt > REPORT_TTL_MS) {
            load(sessionId);
        }
    }

    // ONE card family for every card in the panel: identical padding, radius,
    // border and minimum height, so header/totals/session/model cards read as
    // siblings. The 3-line session cards set the natural height (~66-70 pt);
    // minH stretches the 2-line cards to match, and their content is centered
    // (align:"center" on the row header, justify:"center" on the totals col).
    const CARD_MIN_H = 72;
    const CARD_STYLE = Object.freeze({ w: "full" as const, gap: 2, pad: 8, minH: CARD_MIN_H, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8 });

    function headerRow(view: View, sessionId: string, report: UsageReport | null): ReturnType<typeof ui.frame> {
        const root = report && report.root ? report.root : null;
        const title = root && typeof root.title === "string" && root.title.trim() !== "" ? root.title.trim() : "Token Usage";
        return ui.frame(
            {
                direction: "row",
                w: "full",
                pad: 8,
                minH: CARD_MIN_H,
                gap: 8,
                align: "center",
                fill: "surface-1",
                border: "border-weak",
                borderWidth: 1,
                radius: 8,
                stickyTop: 0,
            },
            [
                // grow+shrink, NOT w:"full": a full-width child would claim the
                // whole row and push the button outside the frame (the old
                // "R" overflow bug). The text column takes the free space and
                // truncates; the button keeps its natural size inside the box.
                ui.col({ grow: 1, shrink: true, gap: 2 }, [
                    ui.text(title, { size: 13, weight: "semibold", truncate: true, shrink: true }),
                    ui.text(sessionId, { size: 11, color: "text-weak", truncate: true, shrink: true }),
                ]),
                ui.button({
                    key: "opencode-usage-report-refresh",
                    text: "Refresh",
                    size: "small",
                    variant: "outline",
                    disabled: state.tag === "loading",
                    help: "Refetch the usage report",
                    onPress: view.Handler(() => {
                        load(sessionId);
                    }),
                }),
            ],
        );
    }

    function totalsCard(report: UsageReport): ReturnType<typeof ui.col> {
        const [headline, breakdown] = totalsLines(report);
        // justify:"center" vertically centers the 2 lines inside the shared
        // minH so the totals card matches the 3-line session cards' height.
        return ui.col({ ...CARD_STYLE, justify: "center" }, [
            ui.text(headline, { size: 12.5, weight: "semibold", wrap: true }),
            ui.text(breakdown, { size: 11, color: "text-weak", wrap: true }),
        ]);
    }

    function buildPanel(view: View, sessionId: string): ReturnType<typeof ui.col> {
        // Render ONLY state that belongs to the CURRENT session: mid-switch,
        // state can briefly still carry the previous session's report/error,
        // and a late response for an old session must never render under the
        // new session's header.
        const report = state.sessionId === sessionId && state.report !== null ? state.report : null;
        const children: Array<ReturnType<typeof ui.text> | ReturnType<typeof ui.frame> | ReturnType<typeof ui.col>> = [];

        children.push(headerRow(view, sessionId, report));

        if (state.sessionId === sessionId && state.error !== "") {
            // The real failure, never truncated away: the user must be able to
            // read (and copy) what went wrong.
            children.push(
                ui.text(state.error, { size: 11, color: "status-danger", wrap: true, selectable: true }),
            );
        }

        if (state.tag === "loading" && !report) {
            children.push(ui.text("Loading usage…", { size: 12, color: "text-weak" }));
        } else if (report && reportIsEmpty(report)) {
            // Only reachable for a validated report: the RPC succeeded and the
            // tree genuinely carries no token data.
            children.push(ui.text("No usage data", { size: 12, color: "text-weak" }));
        } else if (report) {
            children.push(totalsCard(report));

            // Every card is a DIRECT child of the outer column: ONE gap value
            // (8) between all siblings. The old build nested session/model
            // cards in group cols with their own gap 6 inside an outer gap 10,
            // which is what made the spacing look uneven.
            const tree = Array.isArray(report.tree) ? report.tree : [];
            for (const [index, session] of tree.entries()) {
                children.push(
                    ui.col({ ...CARD_STYLE, justify: "center", key: `opencode-usage-report-session-${index}` }, sessionCardLines(session).map((line, lineIndex) =>
                        ui.text(line, {
                            size: lineIndex === 0 ? 12 : 11,
                            weight: lineIndex === 0 ? "semibold" : "regular",
                            color: lineIndex === 0 ? "text-strong" : "text-weak",
                            wrap: true,
                        }),
                    )),
                );
            }

            const perModel = Array.isArray(report.perModel) ? report.perModel : [];
            if (perModel.length > 0) {
                children.push(ui.text("By model", { size: 12, weight: "semibold", color: "text-weak" }));
                for (const [index, model] of perModel.entries()) {
                    children.push(
                        ui.col({ ...CARD_STYLE, justify: "center", key: `opencode-usage-report-model-${index}` }, modelCardLines(model).map((line, lineIndex) =>
                            ui.text(line, {
                                size: lineIndex === 0 ? 12 : 11,
                                weight: lineIndex === 0 ? "semibold" : "regular",
                                color: lineIndex === 0 ? "text-strong" : "text-weak",
                                wrap: true,
                            }),
                        )),
                    );
                }
            }
        }

        // The side region clips its content: without an explicit scroll
        // viewport the By-model cards at the bottom are unreachable (user
        // report). h:"full" + scrollY makes THIS column the scroll viewport
        // (UiBoxProps.h / .scrollY, opencode.d.ts:1032/1178 — "Scrolls
        // vertical overflow"; the virtualList docs confirm "a scrolling
        // column (scrollY: true on an ancestor)" as the standard pattern).
        // The header frame's stickyTop then pins it to the top of this
        // viewport (d.ts:1587: "Pins this frame to the top of its scroll
        // viewport"), so sticky survives.
        return ui.col({ w: "full", h: "full", pad: 12, gap: 8, fill: "bg-base", scrollY: true }, children);
    }

    ctx.AddPanel({
        id: "token-usage-panel",
        title: "Token Usage",
        description: "Token usage for this session and its subagents",
        render: (view, props) => {
            const sessionId = currentSessionId(props);
            if (sessionId === "") {
                return ui.col({ w: "full", pad: 16, gap: 8 }, [
                    ui.text("Token Usage", { size: 13, weight: "semibold" }),
                    ui.text("No active session. Open a session to see token usage.", { size: 12, color: "text-weak" }),
                ]);
            }
            // Kick the fetch outside the memo; render stays synchronous and
            // reads only cached state (mission-control's kick-refresh pattern).
            // First render and session changes load immediately; a report
            // older than the TTL refreshes on any redraw.
            ensureFresh(sessionId, false);
            const version = `${sessionId}:${changed.Version()}:${state.attempt}:${state.tag}`;
            return view.Memo("opencode-usage-report-panel", version, () => buildPanel(view, sessionId));
        },
        onFocus: (props) => {
            // The tab became selected: retry a recent error and refresh a
            // stale report so opening the panel shows current data.
            ensureFresh(currentSessionId(props), true);
        },
    });
});