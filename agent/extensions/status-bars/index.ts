/**
 * custom-footer — custom TUI status bar with real-time session stats.
 *
 * Replaces the default footer on session start with the model and thinking level,
 * token usage and context window %, elapsed time, cwd, git branch, throughput, and
 * the duration of the last query.
 *
 * Formatting, aggregation, and segment rendering live in `./format` (pure, unit-tested).
 */
import type { AssistantMessage } from "@mariozechner/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
} from "@mariozechner/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import {
  accumulateUsage,
  collectTotals,
  formatElapsed,
  MEMORY_STATUS_KEY,
  memoryMark,
  renderTopBar,
  outputTokens,
  otherStatuses,
  parseRouterStatus,
  renderModel,
  renderModelSlot,
  renderBranch,
  renderRouterStatus,
  renderTokenStats,
  resolveModel,
  shortenCwd,
  usageStatuses,
  USAGE_STATUS_KEYS,
  type ModelRef,
  type UsageTotals,
} from "./format.js";
const RENDER_INTERVAL_MS = 30_000;
/** The key autorouter publishes its label under (`ctx.ui.setStatus`). */
const ROUTER_STATUS_KEY = "autorouter";
// ── State ──────────────────────────────────────────────────────────────
type TuiRef = { requestRender(): void };
type FooterHandle = {
  tui: TuiRef;
  data: ReadonlyFooterDataProvider;
  dispose(): void;
};
type FooterState = {
  usageTotals: UsageTotals;
  model: ModelRef | null;
  cwd: string;
  agentStartMs: number;
  lastTps: number;
  lastQueryMs: number;
  footer: FooterHandle | null;
  /** Whether the top bar was installed (its render reads the snapshot below). */
  header: boolean;
  /** Change detector for the top bar: the statuses it shows, as one string. */
  topSnapshot: string;
  /** Raw `agentmemory` status, reduced to its emoji by the top bar. */
  topMemory: string | undefined;
  /** Usage statuses, in `USAGE_STATUS_KEYS` order, for the top bar's right side. */
  topUsages: string[];
};
const state: FooterState = {
  usageTotals: { input: 0, output: 0 },
  model: null,
  cwd: "",
  agentStartMs: 0,
  lastTps: 0,
  lastQueryMs: 0,
  footer: null,
  header: false,
  topSnapshot: "\u0000",
  topMemory: undefined,
  topUsages: [],
};
const requestRender = (): void => state.footer?.tui.requestRender();
const resetTimings = (): void => {
  state.agentStartMs = 0;
  state.lastTps = 0;
  state.lastQueryMs = 0;
};
/** Dispose the active footer (idempotent) and drop the stored handle. */
const disposeFooter = (): void => {
  const footer = state.footer;
  state.footer = null;
  footer?.dispose();
};
/** Drop both bars: a reload or a new session must not leave a stale header. */
const disposeBars = (ctx: ExtensionContext): void => {
  disposeFooter();
  if (state.header) {
    state.header = false;
    ctx.ui.setHeader(undefined);
  }
};
// ── Footer ─────────────────────────────────────────────────────────────
const contextUsagePercent = (ctx: ExtensionContext): number => {
  try {
    return ctx.getContextUsage()?.percent ?? 0;
  } catch {
    return 0;
  }
};
const installFooter = (pi: ExtensionAPI, ctx: ExtensionContext): void => {
  if (ctx.mode !== "tui") return;
  state.cwd = ctx.cwd;
  state.model = (ctx.model as ModelRef | null) ?? null;
  state.usageTotals = collectTotals(ctx);
  ctx.ui.setFooter((tui, theme, data) => {
    const unsubscribe = data.onBranchChange(() => tui.requestRender());
    const timer = setInterval(() => tui.requestRender(), RENDER_INTERVAL_MS);
    const dispose = (): void => {
      clearInterval(timer);
      unsubscribe();
      if (state.footer?.tui === tui) state.footer = null;
    };
    state.footer = { tui, data, dispose };
    return {
      dispose,
      invalidate() { },
      render(width: number): string[] {
        const model = resolveModel(state.model, ctx.model as ModelRef | null);
        const thinking = state.footer ? pi.getThinkingLevel() : "off";
        const statuses = data.getExtensionStatuses();
        const router = statuses.get(ROUTER_STATUS_KEY);
        const segments = [
          // While autorouter drives, the slot answers "who is working now": the
          // phase and its model, instead of the session model nobody is using.
          renderModelSlot(theme, model, thinking, router),
          renderTokenStats(theme, contextUsagePercent(ctx)),
          theme.fg("muted", `⌂ ${shortenCwd(state.cwd || ctx.cwd)}`),
        ];
        const branch = data.getGitBranch();
        if (branch) segments.push(renderBranch(theme, branch));
        // The router label is already in the model slot, so it is not repeated.
        // Each remaining status carries its own colour; the agentmemory marker is
        // the only one that is reduced to its emoji.
        const others = otherStatuses(
          [...statuses].filter(([key]) => key !== MEMORY_STATUS_KEY && !USAGE_STATUS_KEYS.includes(key as never)),
          ROUTER_STATUS_KEY,
        );
        if (others.length > 0) {
          segments.push(
            others.map((segment) => theme.fg(segment.color, segment.text)).join(theme.fg("dim", " | ")),
          );
        }
        if (state.lastTps > 0)
          segments.push(theme.fg("success", `${state.lastTps.toFixed(1)} tok/s`));
        if (state.lastQueryMs > 0) segments.push(theme.fg("dim", formatElapsed(state.lastQueryMs)));
        // What the top bar shows, captured here because the footer factory is the
        // only place Pi hands out the other extensions' statuses. The header reads
        // this snapshot on its next frame; a change asks for that frame.
        const memory = statuses.get(MEMORY_STATUS_KEY);
        const usages = usageStatuses(statuses);
        const snapshot = `${memory ?? ""}\u0000${usages.join("\u0000")}`;
        if (snapshot !== state.topSnapshot) {
          state.topSnapshot = snapshot;
          state.topMemory = memory;
          state.topUsages = usages;
          // Both bars belong to this extension; ask once, and the comparison above
          // stops the loop on the next frame.
          tui.requestRender();
        }
        const line = segments.join(theme.fg("dim", " | "));
        const padding = " ".repeat(Math.max(0, width - visibleWidth(line)));
        return [truncateToWidth(line + padding, width)];
      },
    };
  });
};
/**
 * The top bar: the memory indicator on the left, the usage gauges on the right.
 *
 * It exists because the bottom line had grown past what fits: the model, the
 * context gauge, the directory, the branch and two sets of quota bars competed for
 * one row, and at 80 columns the usage bars were truncated away entirely. Two
 * single-line bars cost one extra row and let each half breathe.
 */
const installHeader = (pi: ExtensionAPI, ctx: ExtensionContext): void => {
  if (ctx.mode !== "tui") return;
  state.header = true;
  ctx.ui.setHeader((_tui, theme) => ({
    invalidate() {},
    render(width: number): string[] {
      return [truncateToWidth(
        renderTopBar(theme, { ...(state.topMemory ? { memory: state.topMemory } : {}), usages: state.topUsages }, width),
        width,
      )];
    },
  }));
};
// ── Extension entry ────────────────────────────────────────────────────
export default function(pi: ExtensionAPI): void {
  pi.on("session_start", async (event, ctx) => {
    if (event.reason === "new" || event.reason === "fork" || event.reason === "startup") {
      resetTimings();
    }
    disposeBars(ctx);
    installHeader(pi, ctx);
    installFooter(pi, ctx);
  });
  pi.on("session_switch", (event, ctx) => {
    state.usageTotals = collectTotals(ctx);
    if (event.reason === "new") resetTimings();
    requestRender();
  });
  pi.on("session_tree", (_event, ctx) => {
    state.usageTotals = collectTotals(ctx);
    requestRender();
  });
  pi.on("session_fork", (_event, ctx) => {
    state.usageTotals = collectTotals(ctx);
    requestRender();
  });
  pi.on("agent_start", () => {
    state.agentStartMs = Date.now();
    state.lastTps = 0;
    state.lastQueryMs = 0;
    requestRender();
  });
  pi.on("agent_end", (event) => {
    if (state.agentStartMs === 0) return;
    const output = event.messages.reduce(
      (total, message) =>
        message.role === "assistant" ? total + outputTokens(message.usage) : total,
      0,
    );
    const elapsed = Date.now() - state.agentStartMs;
    if (elapsed > 0 && output > 0) {
      state.lastTps = output / (elapsed / 1000);
      state.lastQueryMs = elapsed;
    }
    state.agentStartMs = 0;
    requestRender();
  });
  pi.on("turn_end", (event) => {
    if (event.message.role === "assistant") {
      accumulateUsage(state.usageTotals, event.message as AssistantMessage);
      requestRender();
    }
  });
  pi.on("model_select", (event) => {
    state.model = (event.model as ModelRef | null) ?? null;
    requestRender();
  });
  pi.on("session_shutdown", (_event, ctx) => {
    disposeBars(ctx);
  });
}
