/**
 * custom-footer — custom TUI status bar with real-time session stats.
 *
 * Replaces the default footer on session start with the model and thinking level,
 * token usage and context window %, elapsed time, cwd, git branch, throughput, and
 * the duration of the last query.
 *
 * Formatting, aggregation, and segment rendering live in `./format` (pure, unit-tested).
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
} from "@mariozechner/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import {
  formatElapsed,
  MEMORY_STATUS_KEY,
  ROUTER_ENABLED_STATUS_KEY,
  renderTopBar,
  outputTokens,
  otherStatuses,
  renderModelSlot,
  renderBranch,
  renderRule,
  renderTokenStats,
  resolveModel,
  shortenCwd,
  usageStatuses,
  USAGE_STATUS_KEYS,
  type ModelRef,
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
  model: ModelRef | null;
  cwd: string;
  agentStartMs: number;
  lastTps: number;
  lastQueryMs: number;
  footer: FooterHandle | null;
  /** Whether the usage widget was installed. */
  usageWidget: boolean;
  /** Whether the row was pinned at the top of the layout instead of above the input. */
  topRow: boolean;
  /** Puts Pi's layout back; called when the bars are dropped. */
  restoreTopRow: (() => void) | null;
  /** The widget's TUI, so a status change can repaint it too. */
  usageTui: { requestRender?: () => void } | null;
  /** Change detector for the widget: the statuses it shows, as one string. */
  topSnapshot: string;
  /** Raw `agentmemory` status, reduced to its emoji by the widget. */
  topMemory: string | undefined;
  /** Usage statuses, in `USAGE_STATUS_KEYS` order, for the widget's right side. */
  topUsages: string[];
  /** Whether autorouter publishes its status right now, i.e. it is driving a phase. */
  topRouter: boolean;
  /**
   * Whether lean-ctx is loaded.
   *
   * It publishes no status, so its tools are the signal — read once at session start, since
   * the set only changes with a reload.
   */
  leanCtx: boolean;
};
const state: FooterState = {
  model: null,
  cwd: "",
  agentStartMs: 0,
  lastTps: 0,
  lastQueryMs: 0,
  footer: null,
  usageWidget: false,
  topRow: false,
  restoreTopRow: null,
  usageTui: null,
  topSnapshot: "\u0000",
  topMemory: undefined,
  topUsages: [],
  topRouter: false,
  leanCtx: false,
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
/** Drop both bars: a reload or a new session must not leave a stale widget. */
const disposeBars = (ctx: ExtensionContext): void => {
  disposeFooter();
  if (state.usageWidget) {
    state.usageWidget = false;
    state.usageTui = null;
    ctx.ui.setWidget(USAGE_WIDGET_ID, undefined);
  }
  if (state.topRow) {
    state.topRow = false;
    state.restoreTopRow?.();
    state.restoreTopRow = null;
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
  state.leanCtx = (pi.getAllTools?.() ?? []).some((tool: any) => tool?.name === "ctx_read");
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
        // "On" and "working" are different questions: the label key only exists while a phase
        // runs, so following it made the mark flicker with every task. `autorouter-enabled` is
        // set for as long as the router is enabled.
        const routerDriving = Boolean(statuses.get(ROUTER_ENABLED_STATUS_KEY)?.trim()) || Boolean(router?.trim());
        const usages = usageStatuses(statuses);
        const snapshot = `${memory ?? ""}\u0000${routerDriving ? "1" : "0"}\u0000${usages.join("\u0000")}`;
        if (snapshot !== state.topSnapshot) {
          state.topSnapshot = snapshot;
          state.topMemory = memory;
          state.topRouter = routerDriving;
          state.topUsages = usages;
          // Both bars belong to this extension; ask once, and the comparison above
          // stops the loop on the next frame.
          tui.requestRender();
          state.usageTui?.requestRender?.();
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

/**
 * The pinned bar: the memory mark on the left, the usage gauges against the right.
 *
 * It is inserted as a new row at the top of Pi's fullscreen layout when those
 * internals are available. Otherwise it falls back to a widget above the editor:
 * the same line, always on screen, but one row above the prompt rather than at the
 * top — Pi has no public top region (`WidgetPlacement` is `aboveEditor` or
 * `belowEditor`, and `setHeader` is the startup banner, which scrolls away).
 */
const USAGE_WIDGET_ID = "status-bars-usage";

/**
 * Pi's layout tree is reachable through a global symbol, the same one gentle-shell
 * uses (`Symbol.for`, so it is stable across module instances). A component can
 * expose `[NODE]()` instead of `render()` to be placed by the layout engine, which
 * is the only way to put a row **above** Pi's whole fullscreen frame: widgets stop
 * above the editor, and `setHeader` is the startup banner and scrolls away.
 *
 * This is Pi internals, not an API. Everything is guarded and falls back to the
 * widget above the input, so a Pi release that moves these internals loses the top
 * row instead of breaking the bars.
 */
const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");

type LayoutNode = {
  type: string;
  entries?: unknown[];
  gap?: number;
  align?: "stretch" | "start" | "center" | "end";
};
type LayoutComponent = {
  render: (width: number) => string[];
  invalidate: () => void;
  [LAYOUT_NODE]?: () => LayoutNode;
};
type LayoutHost = {
  mode?: string;
  layoutRoot?: LayoutComponent;
  requestRender?: () => void;
};

/**
 * Put `bar` as a new row at the very top of Pi's fullscreen layout.
 *
 * Returns false when the internals are not there (or are not shaped as expected),
 * so the caller can keep the widget fallback.
 */
const installLayoutTopRow = (tui: unknown, bar: LayoutComponent): boolean => {
  try {
    const host = tui as LayoutHost;
    if (host.mode !== "fullscreen") return false;
    const root = host.layoutRoot;
    if (!root || typeof root[LAYOUT_NODE] !== "function") return false;
    const replaced = () => ({
      type: "vstack",
      gap: 0,
      align: "stretch",
      entries: [
        { component: bar, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
        { component: frame, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      ],
    });
    // The frame Pi would have painted, kept as its own node so scrolling, the
    // editor and the footer keep working exactly as before.
    const original = root[LAYOUT_NODE]!;
    const frame: LayoutComponent = {
      render: () => [],
      invalidate() {},
      [LAYOUT_NODE]: () => original.call(root),
    };
    root[LAYOUT_NODE] = replaced;
    // Undo on dispose: a reload must not wrap the layout twice.
    state.restoreTopRow = () => {
      if (root[LAYOUT_NODE] === replaced) root[LAYOUT_NODE] = original;
      host.requestRender?.();
    };
    host.requestRender?.();
    return true;
  } catch {
    return false;
  }
};

const installUsageWidget = (pi: ExtensionAPI, ctx: ExtensionContext): void => {
  if (ctx.mode !== "tui") return;
  state.usageWidget = true;
  ctx.ui.setWidget(
    USAGE_WIDGET_ID,
    (_tui, theme) => {
      state.usageTui = _tui as { requestRender?: () => void };
      const renderRow = (width: number): string[] => {
        const hasBar =
          state.topUsages.length > 0 || Boolean(state.topMemory) || state.topRouter || state.leanCtx;
        const bar = hasBar
          ? [truncateToWidth(
              renderTopBar(
                theme,
                {
                  ...(state.topMemory ? { memory: state.topMemory } : {}),
                  router: Boolean(state.topRouter),
                  leanCtx: state.leanCtx,
                  usages: state.topUsages,
                },
                width,
              ),
              width,
            )]
          : [];
        // The rule goes below the bar whether or not anything is published: it is
        // the separator between the bars and the transcript, not decoration.
        return [...bar, renderRule(theme, width, pi.getThinkingLevel?.() ?? "off")];
      };
      const bar: LayoutComponent = {
        invalidate() {},
        render: renderRow,
      };
      // The pinned top row when Pi's layout is available; otherwise this widget —
      // the same line, one row above the input.
      if (installLayoutTopRow(_tui, bar)) {
        state.topRow = true;
        return { invalidate() {}, render: () => [] };
      }
      return bar;
    },
    { placement: "aboveEditor" },
  );
};
// ── Extension entry ────────────────────────────────────────────────────
export default function(pi: ExtensionAPI): void {
  pi.on("session_start", async (event, ctx) => {
    if (event.reason === "new" || event.reason === "fork" || event.reason === "startup") {
      resetTimings();
    }
    disposeBars(ctx);
    installUsageWidget(pi, ctx);
    installFooter(pi, ctx);
  });
  pi.on("session_switch", (event, ctx) => {
    if (event.reason === "new") resetTimings();
    requestRender();
  });
  pi.on("session_tree", (_event, _ctx) => {
    requestRender();
  });
  pi.on("session_fork", (_event, _ctx) => {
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
  /**
   * Repaint now, and again while an extension's own fetch is still in the air.
   *
   * `usage` publishes its gauges with `setStatus` *after* an HTTP call, and on a
   * real network that lands well after the turn's last paint — the bars then showed
   * the previous provider until the next keypress forced a frame. The renders are
   * cheap (the TUI coalesces them and cached components return the same lines), and
   * three per turn covers a slow endpoint without a permanent fast timer.
   */
  const repaintSoon = (): void => {
    requestRender();
    state.usageTui?.requestRender?.();
    for (const delay of [400, 1200, 3000]) {
      setTimeout(() => {
        requestRender();
        state.usageTui?.requestRender?.();
      }, delay);
    }
  };

  // The router's status value changes without pi repainting this bar, so the event is what
  // makes the compass appear and disappear with the toggle instead of at the next tick. The
  // value comes from the event, not from the footer's next render: the top row is painted
  // before the footer in the same frame, so reading what the footer recorded there would show
  // the previous state — the same lag the rule colour had.
  pi.events?.on?.("autorouter:enabled", (data: unknown) => {
    const enabled = Boolean((data as { enabled?: unknown } | null)?.enabled);
    if (enabled === state.topRouter) return;
    state.topRouter = enabled;
    // Keep the snapshot in step, or the footer's next comparison would republish the old one.
    state.topSnapshot = `${state.topMemory ?? ""}\u0000${enabled ? "1" : "0"}\u0000${state.topUsages.join("\u0000")}`;
    requestRender();
    state.usageTui?.requestRender?.();
  });

  pi.on("turn_end", (event) => {
    if (event.message.role === "assistant") repaintSoon();
  });
  pi.on("model_select", (event) => {
    state.model = (event.model as ModelRef | null) ?? null;
    repaintSoon();
  });
  pi.on("after_provider_response", () => repaintSoon());
  // Pi repaints its own separator lines when the level changes. The rule under the
  // top bar is drawn by a different component in the same frame, so it must be asked
  // to repaint too — otherwise it kept the previous colour for one frame, which reads
  // as "the top line lags a step behind".
  pi.on("thinking_level_select", () => {
    requestRender();
    state.usageTui?.requestRender?.();
  });

  pi.on("session_shutdown", (_event, ctx) => {
    disposeBars(ctx);
  });
}
