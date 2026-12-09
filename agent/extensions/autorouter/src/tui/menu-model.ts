/**
 * autorouter — configuration menu model (pure, no pi-tui).
 *
 * Sections, their rows, and the chain edits behind them. Kept apart from the
 * component so `node --test` can cover it without a terminal.
 */

import type { AutoConfig, ModelRef, RegistryModel, ThinkingLevel } from "../types.js";

export type ChainSection = "boss" | "worker" | "reviewer";
export type Section = ChainSection | "routing" | "classifier" | "ux" | "save" | "discard";

/** Sections whose rows are a model chain, edited the same way. */
export const isChainSection = (id: Section): id is ChainSection =>
  id === "boss" || id === "worker" || id === "reviewer";

export interface SectionDef {
  id: Section;
  label: string;
}

export const SECTIONS: SectionDef[] = [
  { id: "boss", label: "🧠 Boss chain" },
  { id: "worker", label: "🦾 Worker chain" },
  { id: "reviewer", label: "🔎 Reviewer chain (optional)" },
  { id: "routing", label: "🎛  Routing" },
  { id: "classifier", label: "🧭 Classifier" },
  { id: "ux", label: "🎨 UX" },
  { id: "save", label: "💾 Save & exit" },
  { id: "discard", label: "🚫 Discard & exit" },
];

/** First row of a chain section is always the add action. */
export const ADD_ROW = "+ add model…";
export const ADD_CLASSIFIER_ROW = "+ add classifier…";

/**
 * The models of a chain section, read-only.
 *
 * `reviewer` is optional and its absence is meaningful ("the boss reviews"), so
 * rendering must not create the key: only an explicit edit does.
 */
export const chainModels = (config: AutoConfig, id: ChainSection): ModelRef[] =>
  id === "reviewer" ? (config.reviewer?.models ?? []) : config[id].models;

/**
 * Replace a chain's models. Removing the last reviewer deletes the key, which is
 * how "no reviewer configured" is spelled — an empty list would otherwise read
 * as a reviewer chain that is configured and unusable.
 */
export const setChainModels = (config: AutoConfig, id: ChainSection, models: ModelRef[]): void => {
  if (id !== "reviewer") {
    config[id].models = models;
    return;
  }
  if (models.length === 0) delete config.reviewer;
  else config.reviewer = { models };
};

export const sectionSummary = (id: Section, config: AutoConfig): string => {
  switch (id) {
    case "boss":
    case "worker":
    case "reviewer":
      return `${chainModels(config, id).length}`;
    case "routing":
      return `${config.routing.minConfidence.toFixed(2)} · ${config.routing.maxRounds} round(s)`;
    case "classifier":
      return config.routing.classifier.mode === "decision"
        ? `${config.routing.classifier.models.length} model(s)`
        : "off";
    case "ux":
      return (
        [config.ux.statusBar ? "status" : "", config.ux.toast ? "toast" : "", config.ux.log ? "log" : ""]
          .filter(Boolean)
          .join(" ") || "all off"
      );
    default:
      return "";
  }
};

/** `provider/model`, without repeating a provider the model id already carries. */
export const refLabel = (provider: string, model: string): string =>
  model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;

/**
 * A line under a section's rows explaining what the section means.
 *
 * The reviewer section is the one that needs it: leaving it empty is meaningful,
 * and that meaning (the boss reviews) is not visible in the rows themselves. The
 * menu deletes the key when the last model goes, so "no model here" and "not
 * configured" are the same state.
 */
export const sectionNote = (id: Section, config: AutoConfig): string => {
  if (id !== "reviewer") return "";
  return chainModels(config, "reviewer").length === 0
    ? "no model here: the boss chain reviews"
    : "reviews run on this chain instead of the boss";
};

/** The rows shown in the right pane for a section. */
export function sectionRows(section: Section, config: AutoConfig, catalog: RegistryModel[] = []): string[] {
  switch (section) {
    case "boss":
    case "worker":
    case "reviewer":
      return [ADD_ROW, ...chainModels(config, section).map((m, i) => {
        const model = catalog.find((candidate) => candidate.provider === m.provider && candidate.id === m.model);
        const supported = model?.thinkingLevels ?? null;
        const effort = m.thinkingLevel === undefined
          ? "inherit"
          : supported === null
            ? `${m.thinkingLevel} (unknown)`
            : supported.includes(m.thinkingLevel) ? m.thinkingLevel : `${m.thinkingLevel} (unsupported)`;
        return `${i + 1}. ${refLabel(m.provider, m.model)} · effort ${effort}`;
      })];
    case "routing":
      return [
        `min confidence   ${config.routing.minConfidence.toFixed(2)}`,
        `max rounds       ${config.routing.maxRounds}`,
      ];
    case "classifier":
      return [
        `mode: ${config.routing.classifier.mode}`,
        ADD_CLASSIFIER_ROW,
        ...config.routing.classifier.models.map((m, i) => `  ${i + 1}. ${refLabel(m.provider, m.model)}`),
      ];
    case "ux":
      return [
        `status bar   ${config.ux.statusBar ? "on" : "off"}`,
        `toast        ${config.ux.toast ? "on" : "off"}`,
        `verbose log  ${config.ux.log ? "on" : "off"}`,
      ];
    case "save":
      return ["Write the config and exit"];
    case "discard":
      return ["Exit without writing"];
  }
}

export const addRef = (refs: ModelRef[], provider: string, model: string): ModelRef[] => {
  if (refs.some((r) => r.provider === provider && r.model === model)) return refs;
  return [...refs, { provider, model, priority: refs.length + 1 }];
};

/** Cycle one chain entry through inherit and only the catalog's supported levels. */
export function cycleThinkingLevel(ref: ModelRef, model: RegistryModel | undefined): ModelRef {
  const supported = model?.thinkingLevels ?? null;
  if (!supported) {
    if (ref.thinkingLevel === undefined) return ref;
    const { thinkingLevel: _old, ...base } = ref;
    return base;
  }
  const choices: (ThinkingLevel | undefined)[] = [undefined, ...supported];
  const current = choices.findIndex((level) => level === ref.thinkingLevel);
  const next = choices[(current + 1 + choices.length) % choices.length];
  const { thinkingLevel: _old, ...base } = ref;
  return next === undefined ? base : { ...base, thinkingLevel: next };
}

/** Promote an existing chain entry without losing its per-entry settings. */
export function promoteRef(refs: ModelRef[], provider: string, model: string): ModelRef[] {
  const existing = refs.find((ref) => ref.provider === provider && ref.model === model);
  const head: ModelRef = existing
    ? { ...existing, priority: 1 }
    : { provider, model, priority: 1 };
  return [head, ...refs.filter((ref) => ref.provider !== provider || ref.model !== model)
    .map((ref, index) => ({ ...ref, priority: index + 2 }))];
}

export const removeRef = (refs: ModelRef[], index: number): ModelRef[] => {
  if (index < 0 || index >= refs.length) return refs;
  return refs.filter((_, i) => i !== index).map((r, i) => ({ ...r, priority: i + 1 }));
};

/** Reorder a chain; priority follows position, which is the only order the router reads. */
export const moveRef = (refs: ModelRef[], index: number, delta: -1 | 1): ModelRef[] => {
  const target = index + delta;
  if (index < 0 || index >= refs.length || target < 0 || target >= refs.length) return refs;
  const next = [...refs];
  const tmp = next[index]!;
  next[index] = next[target]!;
  next[target] = tmp;
  return next.map((r, i) => ({ ...r, priority: i + 1 }));
};
