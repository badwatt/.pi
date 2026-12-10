/**
 * autorouter — configuration menu.
 *
 * `/autorouter` opens this. Two panes: sections on the left, the selected
 * section's items on the right. h/j/k/l move (left/down/up/right); arrows,
 * Ctrl+h/j/k/l and Enter are aliases.
 *
 * Everything it edits is a working copy: `Save & exit` hands it back, anything
 * else leaves the file untouched.
 */

import { Container, Spacer, Text, fuzzyFilter } from "@earendil-works/pi-tui";
import type { Focusable } from "@earendil-works/pi-tui";
import { bindMatches, isCancelKey, menuKey } from "./keys.js";
import {
  SECTIONS,
  addRef,
  chainModels,
  cycleThinkingLevel,
  cursorAfterMove,
  isChainSection,
  moveRef,
  removeRef,
  sectionRows,
  sectionSummary,
  sectionNote,
  setChainModels,
} from "./menu-model.js";
import type { SectionDef } from "./menu-model.js";
import type { AutoConfig, ClassifierModel, RegistryModel } from "../types.js";

const MAX_VISIBLE = 10;

// ─── Component ─────────────────────────────────────────────────────

interface LocalTheme {
  accent: (text: string) => string;
  muted: (text: string) => string;
  title: (text: string) => string;
}

export interface ConfigMenuOptions {
  config: AutoConfig;
  /** Chat models the session can actually use. */
  models: RegistryModel[];
  /** Decision models for the classifier chain. */
  classifiers: ClassifierModel[];
  theme: { fg: (color: string, text: string) => string };
  /** The TUI handle: without requestRender the screen never repaints. */
  tui?: { requestRender?: () => void };
  /** The injected keybindings manager (docs: prefer it over getKeybindings). */
  keybindings?: { matches?: (data: string, key: string) => boolean };
  onSave: (config: AutoConfig) => void;
  onCancel: () => void;
}

type Mode = { kind: "menu" } | { kind: "picker"; target: "chat" | "classifier" };

export class ConfigMenu extends Container implements Focusable {
  private config: AutoConfig;
  private models: RegistryModel[];
  private classifiers: ClassifierModel[];
  private theme: LocalTheme;
  private onSave: (config: AutoConfig) => void;
  private onCancel: () => void;

  private sectionIndex = 0;
  private itemIndex = 0;
  private focus: "sections" | "items" = "sections";
  private mode: Mode = { kind: "menu" };

  /** Text filter for the picker; handled inline (see handlePickerInput). */
  private query = "";
  private filtered: RegistryModel[] = [];
  private pickerIndex = 0;

  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(v: boolean) {
    this._focused = v;
  }

  private tui: { requestRender?: () => void };
  /**
   * Bound keybinding query. Pi's manager is a class whose `matches` reads its
   * own private state, so detaching the method (`const m = kb.matches`) makes
   * `this` undefined and takes the whole process down. Wrapped once, here, and
   * never handed out as a bare function.
   */
  private matches: (data: string, key: string) => boolean;

  constructor(opts: ConfigMenuOptions) {
    super();
    this.config = structuredClone(opts.config);
    this.models = opts.models;
    this.classifiers = opts.classifiers;
    this.tui = opts.tui ?? {};
    this.matches = bindMatches(opts.keybindings);
    this.theme = {
      accent: (t) => opts.theme.fg("accent", t),
      muted: (t) => opts.theme.fg("muted", t),
      title: (t) => opts.theme.fg("accent", t),
    };
    this.onSave = opts.onSave;
    this.onCancel = opts.onCancel;
    this.rebuild();

  }

  private get section(): SectionDef {
    return SECTIONS[this.sectionIndex]!;
  }

  /** Whether this key press means "leave this level". */
  private isCancel(data: string): boolean {
    return isCancelKey(data) || this.matches(data, "tui.select.cancel");
  }

  /** Raw sequence first, then the host's own bindings as aliases. */
  private resolveKey(data: string, textInput = false): ReturnType<typeof menuKey> {
    const direct = menuKey(data, textInput);
    if (direct !== "none") return direct;
    if (textInput && data.length === 1 && data >= " ") return "none";
    if (this.matches(data, "tui.select.up")) return "up";
    if (this.matches(data, "tui.select.down")) return "down";
    if (this.matches(data, "tui.select.confirm")) return "confirm";
    return "none";
  }

  private rows(): string[] {
    return sectionRows(this.section.id, this.config, this.models);
  }

  private cycleCurrentEffort(): void {
    const section = this.section.id;
    if (!isChainSection(section) || this.itemIndex === 0) return;
    const index = this.itemIndex - 1;
    const models = chainModels(this.config, section);
    const ref = models[index];
    if (!ref) return;
    const model = this.models.find((candidate) => candidate.provider === ref.provider && candidate.id === ref.model);
    const next = [...models];
    next[index] = cycleThinkingLevel(ref, model);
    setChainModels(this.config, section, next);
    this.rebuild();
  }

  // ── Input ────────────────────────────────────────────────────

  handleInput(data: string): void {
    // A UI bug must never take the host down: this runs inside Pi's input
    // loop, where an exception is an uncaughtException (it killed a session
    // once already).
    try {
      this.dispatchInput(data);
    } catch (err) {
      if (this.config.ux.log) console.warn(`[autorouter] menu input failed: ${err}`);
      this.rebuild();
    }
  }

  private dispatchInput(data: string): void {
    if (this.mode.kind === "picker") {
      this.handlePickerInput(data);
      return;
    }
    // Esc (or the configured cancel key) goes back one level and no further: the menu
    // is left only on purpose, through Save or Discard. Closing it on Esc made an
    // accidental keystroke silently throw away a whole configuration session, and the
    // menu is a form — a form is not dismissed with the same key that backs out of a
    // field.
    if (this.isCancel(data)) {
      if (this.focus === "items") {
        this.focus = "sections";
        this.rebuild();
      }
      return;
    }
    if (this.focus === "items" && data.toLowerCase() === "e") {
      this.cycleCurrentEffort();
      return;
    }
    const key = this.resolveKey(data);
    if (key === "none") return;
    if (this.focus === "sections") this.handleSectionsKey(key);
    else this.handleItemsKey(key);
  }

  private handleSectionsKey(key: ReturnType<typeof menuKey>): void {
    if (key === "down") this.sectionIndex = (this.sectionIndex + 1) % SECTIONS.length;
    else if (key === "up") this.sectionIndex = (this.sectionIndex + SECTIONS.length - 1) % SECTIONS.length;
    else if (key === "right" || key === "confirm") {
      if (this.section.id === "save") return this.onSave(this.config);
      if (this.section.id === "discard") return this.onCancel();
      this.focus = "items";
      this.itemIndex = 0;
    }
    this.rebuild();
  }

  private handleItemsKey(key: ReturnType<typeof menuKey>): void {
    const rows = this.rows();
    if (key === "up" || key === "down") {
      const delta = key === "down" ? 1 : -1;
      this.itemIndex = (this.itemIndex + delta + rows.length) % rows.length;
      this.rebuild();
      return;
    }
    if (key === "left") {
      this.focus = "sections";
      this.rebuild();
      return;
    }
    if (key === "right" || key === "confirm") {
      this.activate();
      return;
    }
    if (key === "remove") {
      this.removeCurrent();
      return;
    }
    if (key === "reorderUp" || key === "reorderDown") {
      this.reorderCurrent(key === "reorderUp" ? -1 : 1);
      return;
    }
    if (key === "increment" || key === "decrement") {
      this.adjust(key === "increment" ? 1 : -1);
    }
  }

  /** Enter or the right-navigation key on the focused row. */
  private activate(): void {
    const section = this.section.id;
    const row = this.itemIndex;
    if (isChainSection(section)) {
      if (row === 0) {
        this.openPicker("chat");
        return;
      }
      // A model row: Enter opens nothing by itself; J/K reorder, d removes.
      return;
    }
    if (section === "classifier") {
      if (row === 0) {
        this.config.routing.classifier.mode =
          this.config.routing.classifier.mode === "decision" ? "off" : "decision";
        this.rebuild();
        return;
      }
      if (row === 1) {
        this.openPicker("classifier");
        return;
      }
      return;
    }
    if (section === "ux") {
      if (row === 0) this.config.ux.statusBar = !this.config.ux.statusBar;
      else if (row === 1) this.config.ux.toast = !this.config.ux.toast;
      else if (row === 2) this.config.ux.log = !this.config.ux.log;
      this.rebuild();
      return;
    }
    if (section === "routing") {
      this.adjust(1);
    }
  }

  private adjust(delta: 1 | -1): void {
    const section = this.section.id;
    if (section === "routing") {
      if (this.itemIndex === 0) {
        const next = Math.round((this.config.routing.minConfidence + delta * 0.05) * 100) / 100;
        this.config.routing.minConfidence = Math.min(0.95, Math.max(0, next));
      } else if (this.itemIndex === 1) {
        this.config.routing.maxRounds = Math.min(10, Math.max(1, this.config.routing.maxRounds + delta));
      }
      this.rebuild();
    }
  }

  private removeCurrent(): void {
    const section = this.section.id;
    const modelIndex = this.itemIndex - 1;
    if (isChainSection(section)) {
      setChainModels(this.config, section, removeRef(chainModels(this.config, section), modelIndex));
    } else if (section === "classifier") {
      this.config.routing.classifier.models = removeRef(
        this.config.routing.classifier.models,
        this.itemIndex - 2,
      );
    }
    this.itemIndex = Math.max(0, this.itemIndex - 1);
    this.rebuild();
  }

  private reorderCurrent(delta: -1 | 1): void {
    const section = this.section.id;
    const modelIndex = this.itemIndex - 1;
    if (isChainSection(section)) {
      setChainModels(this.config, section, moveRef(chainModels(this.config, section), modelIndex, delta));
      const rows = this.rows().length;
      this.itemIndex = Math.min(rows - 1, Math.max(1, this.itemIndex + delta));
    } else if (section === "classifier") {
      const models = this.config.routing.classifier.models;
      // `mode` and `+ add` sit above the models, so the cursor is only dragged when
      // the move really happened — otherwise J/K on those rows would jump onto a model.
      const next = cursorAfterMove(models, this.itemIndex - 2, delta, this.itemIndex, 2, this.rows().length);
      if (next !== null) {
        this.config.routing.classifier.models = moveRef(models, this.itemIndex - 2, delta);
        this.itemIndex = next;
      }
    }
    this.rebuild();
  }

  // ── Picker ───────────────────────────────────────────────────

  private openPicker(target: "chat" | "classifier"): void {
    this.mode = { kind: "picker", target };
    this.query = "";
    this.filtered = target === "chat" ? this.models : (this.classifiers as unknown as RegistryModel[]);
    this.pickerIndex = 0;
    this.rebuild();
  }

  private closePicker(): void {
    this.mode = { kind: "menu" };
    this.rebuild();
  }

  private refilter(): void {
    const source = this.mode.kind === "picker" && this.mode.target === "classifier"
      ? (this.classifiers as unknown as RegistryModel[])
      : this.models;
    const query = this.query.trim().toLowerCase();
    this.filtered = query ? fuzzyFilter(source, query, (m) => `${m.id} ${m.provider}`) : [...source];
    this.pickerIndex = 0;
  }

  /**
   * Filtering is handled here, not by a nested `Input`.
   *
   * A focused child widget made the picker paint only its title (the tree was
   * being drawn while the focus change was in flight), and it swallowed the
   * navigation keys. Plain characters and backspace are cheap to handle; a
   * widget is not worth either bug.
   */
  private handlePickerInput(data: string): void {
    if (this.isCancel(data)) return this.closePicker();
    // Backspace / Ctrl+h delete one character here: this view has a text filter,
    // so "back" means Esc.
    if (data === "\x7f" || data === "\x08") {
      if (this.query.length === 0) return this.closePicker();
      this.query = this.query.slice(0, -1);
      this.refilter();
      this.rebuild();
      return;
    }
    const key = this.resolveKey(data, true);
    if (key === "confirm" || key === "right") {
      this.confirmPick();
      return;
    }
    if (key === "up" || key === "down") {
      const n = this.filtered.length;
      if (n === 0) return;
      this.pickerIndex = (this.pickerIndex + (key === "down" ? 1 : -1) + n) % n;
      this.rebuild();
      return;
    }
    if (data.length === 1 && data >= " ") {
      this.query += data;
      this.refilter();
      this.rebuild();
    }
  }

  private confirmPick(): void {
    if (this.mode.kind !== "picker") return;
    const picked = this.filtered[this.pickerIndex];
    if (picked) {
      if (this.mode.target === "classifier") {
        this.config.routing.classifier.models = addRef(
          this.config.routing.classifier.models,
          picked.provider,
          picked.id,
        );
        this.config.routing.classifier.mode = "decision";
      } else if (isChainSection(this.section.id)) {
        setChainModels(
          this.config,
          this.section.id,
          addRef(chainModels(this.config, this.section.id), picked.provider, picked.id),
        );
      }
    }
    this.mode = { kind: "menu" };
    this.rebuild();
  }

  // ── Rendering ────────────────────────────────────────────────

  /** A render error must not take the draw loop down either. */
  render(width: number): string[] {
    try {
      return super.render(width);
    } catch {
      return ["autorouter: render error"];
    }
  }

  private rebuild(): void {
    this.clear();
    if (this.mode.kind === "picker") {
      this.renderPicker();
    } else {
      this.renderMenu();
    }
    // Repaint LAST: requestRender schedules a draw of the current tree, so
    // asking before the children are swapped paints the previous screen. That
    // is why the picker first appeared empty and why `Esc` looked dead — the
    // redraw had already been requested against the old tree.
    this.tui.requestRender?.();
  }

  private itemHint(): string {
    const section = this.section.id;
    if (isChainSection(section)) {
      return this.itemIndex === 0
        ? "j/k move · l/Enter add model · h back"
        : "j/k move · d delete · J/K reorder · e effort · h back";
    }
    if (section === "classifier") {
      if (this.itemIndex === 0) return "j/k move · l/Enter toggle · h back";
      if (this.itemIndex === 1) return "j/k move · l/Enter add classifier · h back";
      return "j/k move · d delete · J/K reorder · h back";
    }
    if (section === "routing") return "j/k move · Enter adjust · h back";
    return "j/k move · Enter toggle · h back";
  }

  private renderMenu(): void {
    this.addChild(new Text(this.theme.title("autorouter — configuration"), 0, 0));
    this.addChild(new Spacer(1));

    // One pane at a time: sections, then the selected section's rows. A
    // two-column layout put another section's row next to the marker and read
    // as if it belonged there.
    if (this.focus === "sections") {
      for (let i = 0; i < SECTIONS.length; i++) {
        const def = SECTIONS[i]!;
        const summary = sectionSummary(def.id, this.config);
        const text = `${i === this.sectionIndex ? "▸ " : "  "}${def.label}${summary ? `  (${summary})` : ""}`;
        this.addChild(new Text(i === this.sectionIndex ? this.theme.accent(text) : text, 0, 0));
      }
      this.addChild(new Spacer(1));
      this.addChild(new Text(this.theme.muted("j/k move · l or Enter open · Esc back · leave via Save or Discard"), 0, 0));
      return;
    }

    this.addChild(new Text(this.theme.muted(this.section.label), 0, 0));
    this.addChild(new Spacer(1));
    const rows = this.rows();
    const start = Math.max(0, Math.min(this.itemIndex - Math.floor(MAX_VISIBLE / 2), rows.length - MAX_VISIBLE));
    const end = Math.min(start + MAX_VISIBLE, rows.length);
    for (let i = start; i < end; i++) {
      const text = `${i === this.itemIndex ? "→ " : "  "}${rows[i]}`;
      this.addChild(new Text(i === this.itemIndex ? this.theme.accent(text) : text, 0, 0));
    }
    if (rows.length > MAX_VISIBLE) {
      this.addChild(new Text(this.theme.muted(`  (${this.itemIndex + 1}/${rows.length})`), 0, 0));
    }
    const note = sectionNote(this.section.id, this.config);
    if (note) {
      this.addChild(new Spacer(1));
      this.addChild(new Text(this.theme.muted(`  ${note}`), 0, 0));
    }
    this.addChild(new Spacer(1));
    this.addChild(new Text(this.theme.muted(this.itemHint()), 0, 0));
  }

  private renderPicker(): void {
    const isClassifier = this.mode.kind === "picker" && this.mode.target === "classifier";
    this.addChild(new Text(this.theme.title(isClassifier ? "Add classifier" : "Add model"), 0, 0));
    this.addChild(new Spacer(1));
    this.addChild(new Text(`  filter: ${this.query}▏`, 0, 0));
    this.addChild(new Spacer(1));

    const total = this.filtered.length;
    if (total === 0) {
      this.addChild(new Text(this.theme.muted("  no match"), 0, 0));
    } else {
      const start = Math.max(0, Math.min(this.pickerIndex - Math.floor(MAX_VISIBLE / 2), total - MAX_VISIBLE));
      const end = Math.min(start + MAX_VISIBLE, total);
      for (let i = start; i < end; i++) {
        const m = this.filtered[i]!;
        const selected = i === this.pickerIndex;
        const line = `${selected ? "→ " : "  "}${m.id} [${m.provider}]`;
        this.addChild(new Text(selected ? this.theme.accent(line) : line, 0, 0));
      }
      if (start > 0 || end < total) {
        this.addChild(new Text(this.theme.muted(`  (${this.pickerIndex + 1}/${total})`), 0, 0));
      }
    }

    this.addChild(new Spacer(1));
    this.addChild(new Text(this.theme.muted("Type to filter · ↑/↓ move · Enter add · Backspace edit · Esc back"), 0, 0));
  }
}

export function createConfigMenu(opts: ConfigMenuOptions): ConfigMenu {
  return new ConfigMenu(opts);
}
