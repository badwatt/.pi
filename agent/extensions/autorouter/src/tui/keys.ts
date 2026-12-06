/**
 * autorouter — menu keys (pure).
 *
 * The menu is driven by h/j/k/l (vim style), with Ctrl+h/j/k/l and arrows as
 * aliases. In text-input contexts the plain letters are left for typing. `\r`
 * is Enter and `\n` is Ctrl+j: in raw mode they are distinct.
 */

export type MenuKey =
  | "down"
  | "up"
  | "right"
  | "left"
  | "confirm"
  | "remove"
  | "reorderUp"
  | "reorderDown"
  | "increment"
  | "decrement"
  | "none";

const CONTROL_KEYS: ReadonlyMap<string, MenuKey> = new Map([
  ["\x0b", "up"], ["\x1b[A", "up"],
  ["\n", "down"], ["\x1b[B", "down"],
  ["\x0c", "right"], ["\x1b[C", "right"],
  ["\x08", "left"], ["\x7f", "left"], ["\x1b[D", "left"],
]);
const VIM_KEYS: ReadonlyMap<string, MenuKey> = new Map([
  ["k", "up"], ["j", "down"], ["l", "right"], ["h", "left"],
]);

export function menuKey(data: string, textInput = false): MenuKey {
  const movement = CONTROL_KEYS.get(data) ?? (textInput ? undefined : VIM_KEYS.get(data));
  if (movement) return movement;
  if (data === "\r") return "confirm"; // Enter
  if (!textInput && data === "d") return "remove";
  if (!textInput && data === "K") return "reorderUp";
  if (!textInput && data === "J") return "reorderDown";
  if (!textInput && (data === "+" || data === "=")) return "increment";
  if (!textInput && (data === "-" || data === "_")) return "decrement";
  return "none";
}

/** Cancel is Esc alone; it is checked separately so arrows (ESC [ …) are not caught. */
export const isCancelKey = (data: string): boolean => data === "\x1b";

export interface KeybindingsLike {
  matches?: (data: string, key: string) => boolean;
}

/**
 * Bind the host's keybinding manager to a plain function.
 *
 * Pi's manager is a class: its `matches` reads private state through `this`.
 * Detaching the method (`const m = kb.matches`) loses that receiver and throws
 * `undefined is not an object (evaluating 'this.keysById')` — inside the input
 * loop, which is an uncaughtException that kills the session. Calling through
 * the object here, once, keeps the receiver; the try/catch keeps a host change
 * from ever taking the process down, and the raw keys still work.
 */
export function bindMatches(kb: KeybindingsLike | undefined): (data: string, key: string) => boolean {
  return (data, key) => {
    try {
      return kb?.matches?.(data, key) === true;
    } catch {
      return false;
    }
  };
}
