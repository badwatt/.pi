/**
 * autorouter — menu keys (pure).
 *
 * The menu is driven by Ctrl+h/j/k/l (vim style), with the arrow keys and
 * Enter as aliases so a non-vim user is never stuck. `\r` is Enter and `\n` is
 * Ctrl+j: in raw mode they are distinct, which is what lets Enter confirm while
 * Ctrl+j navigates.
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

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";

export function menuKey(data: string): MenuKey {
  if (data === "\x0b" || data === UP) return "up"; // Ctrl+k
  if (data === "\n" || data === DOWN) return "down"; // Ctrl+j
  if (data === "\x0c" || data === RIGHT) return "right"; // Ctrl+l
  if (data === "\x08" || data === "\x7f" || data === LEFT) return "left"; // Ctrl+h
  if (data === "\r") return "confirm"; // Enter
  if (data === "x") return "remove";
  if (data === "K") return "reorderUp";
  if (data === "J") return "reorderDown";
  if (data === "+" || data === "=") return "increment";
  if (data === "-" || data === "_") return "decrement";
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
