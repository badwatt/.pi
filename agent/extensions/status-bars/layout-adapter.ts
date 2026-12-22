/**
 * Adapter around Pi's fullscreen layout internals.
 *
 * The top row is inserted into Pi's layout tree through the `layout-node`
 * symbol gentle-shell also uses. That is an internal contract, not a public
 * API, so every assumption lives here behind a shape check; a Pi release that
 * changes the shape returns `{ installed: false }` and the caller keeps its
 * widget fallback instead of breaking the bars.
 */

/** Bump when the assumptions about the layout node change. */
export const LAYOUT_ADAPTER_VERSION = 1;

/** Stable across module instances, including a `/reload`. */
export const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");

export interface LayoutNode {
  type: string;
  entries?: unknown[];
  gap?: number;
  align?: "stretch" | "start" | "center" | "end";
  [key: string]: unknown;
}

export interface LayoutComponent {
  render: (width: number) => string[];
  invalidate: () => void;
  [LAYOUT_NODE]?: () => LayoutNode;
}

interface LayoutHost {
  mode?: unknown;
  layoutRoot?: unknown;
  requestRender?: unknown;
}

export type TopRowInstall =
  | { installed: true; restore: () => void }
  | { installed: false };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isNode = (value: unknown): value is LayoutNode =>
  isRecord(value) && typeof value.type === "string" && (value.entries === undefined || Array.isArray(value.entries));

const requestRenderOf = (host: LayoutHost): (() => void) | undefined =>
  typeof host.requestRender === "function" ? (host.requestRender as () => void) : undefined;

/**
 * Put `bar` as a new row at the very top of Pi's fullscreen layout.
 *
 * Returns `{ installed: false }` when the host is not fullscreen or the layout
 * internals are missing or shaped differently than this adapter expects.
 */
export const installLayoutTopRow = (tui: unknown, bar: LayoutComponent): TopRowInstall => {
  try {
    if (!isRecord(tui)) return { installed: false };
    const host = tui as LayoutHost;
    if (host.mode !== "fullscreen") return { installed: false };
    if (!isRecord(host.layoutRoot)) return { installed: false };
    const root = host.layoutRoot as LayoutComponent;
    if (typeof root[LAYOUT_NODE] !== "function") return { installed: false };

    const original = root[LAYOUT_NODE]!;
    const sample = original.call(root);
    // Shape/version check: the old node must be a layout node before wrapping it.
    if (!isNode(sample)) return { installed: false };

    const frame: LayoutComponent = {
      render: () => [],
      invalidate() {},
      [LAYOUT_NODE]: () => original.call(root),
    };
    const replaced = (): LayoutNode => ({
      type: "vstack",
      gap: 0,
      align: "stretch",
      entries: [
        { component: bar, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
        { component: frame, basis: 0, grow: 1, shrink: 1, minSize: 1 },
      ],
    });

    root[LAYOUT_NODE] = replaced;
    const requestRender = requestRenderOf(host);
    const restore = (): void => {
      if (root[LAYOUT_NODE] === replaced) root[LAYOUT_NODE] = original;
      requestRender?.();
    };
    requestRender?.();
    return { installed: true, restore };
  } catch {
    return { installed: false };
  }
};
