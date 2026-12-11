/**
 * status-bars — pure helpers for formatting and bar segments.
 *
 * This module has no runtime dependency on Pi packages (type-only imports only), so the
 * logic can be unit-tested in isolation with `node --test`.
 */
import type { Theme } from "@mariozechner/pi-coding-agent";

// ── Types ──────────────────────────────────────────────────────────────

export type ModelRef = { id: string; provider?: string };

export type TokenUsage = { output?: unknown };

export type ContextColor = "error" | "warning" | "success";

export type ThinkingColor = "warning" | "accent" | "dim" | "muted";

// ── Constants ──────────────────────────────────────────────────────────

const CWD_SEGMENTS = 2;
/** gentle-shell's thresholds, adopted so the two bars read the same: amber at 80,
 *  red at 95. The old 50/75 warned so early that the colour stopped meaning
 *  "act soon". */
const PCT_WARNING = 80;
const PCT_ERROR = 95;

// ── Formatting ─────────────────────────────────────────────────────────

/** Compact duration: `500ms`, `12s`, `3m5s`, `2h7m`. */
export const formatElapsed = (ms: number): string => {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  if (minutes < 60) return `${minutes}m${remSeconds > 0 ? `${remSeconds}s` : ""}`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h${remMinutes > 0 ? `${remMinutes}m` : ""}`;
};

const tokenCount = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

// ── Usage aggregation ──────────────────────────────────────────────────

export const outputTokens = (usage: TokenUsage | undefined): number => tokenCount(usage?.output);

// ── Presentation ───────────────────────────────────────────────────────

/** Merge the selected model with the session fallback, keeping the first value found. */
export const resolveModel = (current: ModelRef | null, fallback: ModelRef | null): ModelRef => ({
  id: current?.id ?? fallback?.id ?? "no-model",
  provider: current?.provider ?? fallback?.provider,
});

/** Last `CWD_SEGMENTS` path segments, or the full path when shorter. */
export const shortenCwd = (cwd: string): string => {
  const parts = cwd.split("/");
  return parts.length > CWD_SEGMENTS ? parts.slice(-CWD_SEGMENTS).join("/") : cwd;
};

/**
 * The branch mark: a Nerd Font glyph (U+E0A0), not an emoji and not `⎇`.
 *
 * `⎇` is a technical key symbol drawn from the monospaced font, so it came out
 * tiny next to `◆` and `⌂`; the herb emoji was too wide. U+E0A0 is the Powerline
 * branch mark most prompts use, and it needs a Nerd Font to render — with a plain
 * font it shows as a box, and `U+F418` (Font Awesome git branch) or `U+F126` (the
 * git logo) are the alternatives.
 */
export const BRANCH_MARK = String.fromCodePoint(0xe0a0);

/** `branch` in accent, behind the branch mark. */
export const renderBranch = (theme: Theme, branch: string): string =>
  theme.fg("accent", `${BRANCH_MARK} ${branch}`);

export const contextPercentColor = (percent: number): ContextColor =>
  percent >= PCT_ERROR ? "error" : percent >= PCT_WARNING ? "warning" : "success";

/** Cells in the context gauge. Eight is enough to read at a glance without
 *  stealing the room the model and the counters need. */
export const CONTEXT_BAR_CELLS = 8;

/**
 * The context gauge, in the shape gentle-shell uses: `▰▰▰▰▱▱▱▱`.
 *
 * A percentage alone reads as a number you have to interpret; the bar reads as
 * "how full is it" before you have interpreted anything. Rounded, and clamped, so
 * a NaN or an overflowing estimate cannot produce a bar of the wrong length.
 */
export const contextBar = (percent: number, cells: number = CONTEXT_BAR_CELLS): string => {
  const total = Math.max(1, Math.floor(cells));
  const usable = Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
  const filled = Math.round((usable / 100) * total);
  return "▰".repeat(filled) + "▱".repeat(total - filled);
};

export const thinkingColor = (level: string): ThinkingColor =>
  level === "high" ? "warning" : level === "medium" ? "accent" : level === "low" ? "dim" : "muted";

export const renderModel = (theme: Theme, model: ModelRef, thinking: string): string => {
  const marker = theme.fg(thinkingColor(thinking), "◆");
  return model.provider
    ? `${marker} ${theme.fg("dim", model.provider)}${theme.fg("dim", "/")}${theme.fg("accent", model.id)}`
    : `${marker} ${theme.fg("accent", model.id)}`;
};

// ── Router status in the model slot ────────────────────────────────────

/** The three roles autorouter drives, plus answering: its label names the phase. */
export type RouterRole = "plan" | "work" | "review" | "answer";

const ROUTER_COLORS: Record<RouterRole, "accent" | "success" | "warning" | "dim"> = {
  plan: "accent",
  work: "success",
  review: "warning",
  answer: "dim",
};

/**
 * Split `[🧠 plan · astra]` into the phase it names and the text to show.
 *
 * The brackets are autorouter's own framing and would read as noise in the
 * footer, where the `◆` marker already delimits the segment.
 */
export const parseRouterStatus = (status: string): { role: RouterRole | null; text: string } => {
  const text = status.trim().replace(/^\[/, "").replace(/\]$/, "").trim();
  // An optional leading emoji, then the phase word: `🧠 plan · astra`.
  const match = /^(?:\S+\s+)?(plan|work|review|answer)\b/.exec(text);
  const role = (match?.[1] ?? null) as RouterRole | null;
  return { role, text };
};

/** The autorouter label as a footer segment, coloured by the phase it is in. */
export const renderRouterStatus = (theme: Theme, status: string): string => {
  const { role, text } = parseRouterStatus(status);
  const color = role ? ROUTER_COLORS[role] : "dim";
  return `${theme.fg(color, "◆")} ${theme.fg(color, text)}`;
};

/**
 * What goes in the model slot: the router's phase while it is driving, the
 * model otherwise. This is the whole point of the slot — one place that answers
 * "what is working right now", instead of two segments saying it twice.
 */
export const renderModelSlot = (
  theme: Theme,
  model: ModelRef,
  thinking: string,
  routerStatus: string | undefined,
): string =>
  routerStatus && routerStatus.trim()
    ? renderRouterStatus(theme, routerStatus)
    : renderModel(theme, model, thinking);

/**
 * Extension statuses for the trailing segment, minus the one already shown in
 * the model slot: otherwise the router would appear twice on the same line.
 *
 * Each carries the colour it should be drawn in. Only the agentmemory status is
 * reduced: it publishes `🧠 agentmemory` / `🧠 agentmemory off`, which says in
 * words what a colour says in one character, and the word took more room than
 * every other status put together. Its colour is the state: accent when healthy,
 * dim when the daemon is not answering. The emoji renders monochrome or in
 * colour depending on the terminal and its font, so `dim` reads as "off" in
 * most setups — that is the terminal's choice, not this function's.
 */
export interface StatusSegment {
  text: string;
  color: "dim" | "accent";
}

/**
 * The memory indicator for the top bar's left side: the emoji from the plugin's
 * `🧠 agentmemory` / `🧠 agentmemory off`, coloured by state.
 *
 * The word said in eight characters what the colour says in one, and it took more
 * room than every other status put together. Empty when the plugin publishes
 * nothing, so the bar simply starts with the usages.
 */
export const memoryMark = (theme: Theme, value: string | undefined): string => {
  const text = value?.trim();
  if (!text) return "";
  // Published `🧠 agentmemory off` means the plugin is there but its daemon is not.
  // A dim mark for that was indistinguishable from the healthy one on a terminal with a
  // colour emoji font, so the mark now appears only when memory actually works.
  if (/\boff\b/i.test(text)) return "";
  const marker = text.split(/\s+/)[0] ?? "";
  return marker ? theme.fg("accent", marker) : "";
};

export const otherStatuses = (entries: Iterable<[string, string]>, skip: string): StatusSegment[] => {
  const out: StatusSegment[] = [];
  for (const [key, value] of entries) {
    if (key === skip) continue;
    if (IGNORED_STATUS_KEYS.includes(key as never)) continue;
    if (!value?.trim()) continue;
    out.push({ text: value, color: "dim" });
  }
  return out;
};

/**
 * The context segment, in gentle-shell's shape: `ctx ▰▰▰▰▱▱▱▱  45%`.
 *
 * The `ctx` label is what makes the gauge readable on a footer that also carries
 * a model, an elapsed time and a directory — without it the bar is a run of
 * blocks with no owner. The gap after the bar is two spaces, not one: `▱` is an
 * ambiguous-width character, and most terminals draw it double-width, so a single
 * space reads narrower than the one after `ctx`. The input/output counts that used
 * to sit here are gone on request; the gauge answers "how full is it" on its own.
 */
/**
 * Statuses this bar must ignore everywhere: not on the top row, not in the footer.
 *
 * `ollama-usage` is what `pi-ollama-cloud` publishes for its own bar. The vendored
 * `usage` draws the Ollama Cloud gauges now, so showing that key too would put
 * two Ollama sets on screen the moment the plugin's `usageStatus` is turned back on.
 */
export const IGNORED_STATUS_KEYS = ["ollama-usage"] as const;

/**
 * Statuses that belong to the top bar's right side: the usage indicators other
 * extensions publish. Everything else stays in the bottom bar.
 */
export const USAGE_STATUS_KEYS = ["usage"] as const;

/**
 * The router's mark: a compass, because its job is choosing which way a request goes.
 *
 * Shown while autorouter is driving a phase, which is exactly when it publishes its status
 * key — between tasks it clears the key and the mark goes with it.
 */
export const ROUTER_MARK = "\u{1F9ED}";

/**
 * lean-ctx's mark: a feather, for a context trimmed to fit.
 *
 * It has no status key to read, so the session's knowledge of its tools is the signal: the
 * extension is loaded and will answer `ctx_*` calls.
 */
export const LEAN_CTX_MARK = "\u{1FAB6}";

/**
 * The key autorouter publishes while it is enabled.
 *
 * The label key it also publishes only lives for the duration of a phase, which is too
 * narrow for a mark that answers "is the router in play".
 */
export const ROUTER_ENABLED_STATUS_KEY = "autorouter-enabled";

/** The memory indicator, reduced to its emoji, on the top bar's left side. */
export const MEMORY_STATUS_KEY = "agentmemory";

/**
 * Spaces between the left and right halves of a bar.
 *
 * Never negative: a bar that cannot fit both halves keeps one space, and the
 * caller's truncation decides what to drop. Returns the gap so the caller can
 * pad, which is what makes the right half sit against the edge.
 */
export const barGap = (leftWidth: number, rightWidth: number, width: number): number =>
  Math.max(1, width - leftWidth - rightWidth);

/** Usage strings published by other extensions, in a stable order. */
export const usageStatuses = (
  entries: Iterable<[string, string]>,
  keys: readonly string[] = USAGE_STATUS_KEYS,
): string[] => {
  const byKey = new Map<string, string>();
  for (const [key, value] of entries) {
    if (!value?.trim()) continue;
    byKey.set(key, value.trim());
  }
  return keys.map((key) => byKey.get(key)).filter((value): value is string => value !== undefined);
};

/** Columns a string occupies once the ANSI escapes are gone. */
export const plainWidth = (text: string): number => text.replace(/\x1b\[[0-9;]*m/g, "").length;

/**
 * The top bar: the memory mark on the left, the usage gauges against the right edge.
 *
 * Widths are counted with the escapes stripped, not with `String.length`: the
 * usage strings arrive already coloured by the extension that publishes them, and
 * measuring their bytes made the gap one space instead of filling the line — the
 * gauges sat at the left edge while looking correct in a unit test whose fake
 * theme had no escapes in the values.
 */
export const renderTopBar = (
  theme: Theme,
  parts: { memory?: string; router?: boolean; leanCtx?: boolean; usages: string[] },
  width: number,
): string => {
  // Left-packed, in a fixed order: a mark that is absent takes no room, so the next one
  // moves into its place instead of leaving a hole.
  const marks = [
    memoryMark(theme, parts.memory),
    parts.router ? theme.fg("accent", ROUTER_MARK) : "",
    parts.leanCtx ? theme.fg("accent", LEAN_CTX_MARK) : "",
  ].filter(Boolean);
  const left = marks.join(" ");
  const usages = parts.usages.join(theme.fg("dim", "  "));
  return left + " ".repeat(barGap(plainWidth(left), plainWidth(usages), width)) + usages;
};

/**
 * The percentage shown next to the gauge, clamped.
 *
 * An estimate can overshoot the window — a real run rendered `318%` — and a number
 * past 100 reads as a broken widget instead of as "this does not fit". The gauge is
 * already clamped, so the number follows it, and a non-finite value shows 0%.
 */
export const displayPercent = (percent: number): string => {
  if (!Number.isFinite(percent)) return "0%";
  return `${Math.round(Math.min(100, Math.max(0, percent)))}%`;
};

/**
 * A full-width rule under the top bar, in the colour Pi paints its own separators —
 * the lines above and below the editor — which is `theme.getThinkingBorderColor`.
 *
 * Those lines change with the thinking level (measured: 4 at low, 6 at medium, 5 at
 * high, 13 at xhigh), so the rule asks for the same colour instead of picking a theme
 * token: a fixed `accent` matched only by accident, and the `◆` marker's colour never
 * matched at all — it is a different mapping.
 */
export const renderRule = (theme: Theme, width: number, level: string): string => {
  const line = "─".repeat(Math.max(0, Math.floor(width)));
  const border = (theme as unknown as {
    getThinkingBorderColor?: (thinkingLevel: string) => (text: string) => string;
  }).getThinkingBorderColor;
  if (typeof border === "function") {
    try {
      return border.call(theme, level)(line);
    } catch {
      // A theme that throws here must not take the bar down with it.
    }
  }
  return theme.fg("accent", line);
};

export const renderTokenStats = (theme: Theme, percent: number): string =>
  theme.fg(contextPercentColor(percent), `ctx ${contextBar(percent)}  ${displayPercent(percent)}`);
