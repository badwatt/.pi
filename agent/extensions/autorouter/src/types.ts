/**
 * autorouter — shared shapes.
 *
 * Two roles, one session: the boss plans, answers and reviews; the worker
 * implements. A decision model picks which role starts the turn.
 */

export type Phase = "idle" | "plan" | "work" | "review" | "answer";

/**
 * What the classifier decided for this user turn.
 *
 * `plan` and `direct` both mean work has to happen. `answer` means it does not:
 * the request is a question or an explanation, and the turn ends with a reply.
 * Without it a question had to be called a plan, which made the label, the toast
 * and the accuracy numbers describe something that was not happening.
 */
export type Effort = "direct" | "plan" | "answer";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelRef {
  provider: string;
  model: string;
  priority: number;
  /** Optional per-entry override; omitted entries inherit Pi's selected level. */
  thinkingLevel?: ThinkingLevel;
}

/**
 * A model's price list, in USD per million tokens. Pi reports each response's
 * cost already priced; this is what a comparable baseline needs.
 */
export interface Pricing {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** A resolved model that can drive the session. */
export interface RoleModel {
  provider: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
}

export interface ClassifierConfig {
  /** `decision` uses a pi classifier (Jev/Clef class); `off` always plans. */
  mode: "decision" | "off";
  models: ModelRef[];
  timeoutMs: number;
}

export interface AutoConfig {
  enabled: boolean;
  boss: { models: ModelRef[] };
  worker: { models: ModelRef[] };
  /**
   * Optional chain for the three review turns (failure, changes, ask_boss).
   * Absent means the boss reviews, which is the original behaviour. It is never
   * defaulted: a config without the key must stay without the key.
   */
  reviewer?: { models: ModelRef[] };
  routing: {
    classifier: ClassifierConfig;
    /** Below this the verdict is treated as uncertain, and plans. */
    minConfidence: number;
    /** Worker → review cycles before the boss's answer is final. */
    maxRounds: number;
    /** Worker → boss questions allowed per task; 0 disables `ask_boss`. */
    maxAskBoss: number;
    /** When a finished worker run is worth reviewing (see review.ts). */
    review: ReviewConfig;
    /**
     * Headroom kept under the model's window when trimming the request's output
     * limit, so a low input estimate cannot overrun the window. 0 disables it.
     */
    outputMarginTokens: number;
  };
  ux: { statusBar: boolean; toast: boolean; log: boolean };
}

/**
 * Post-worker review policy.
 *
 * A worker that changes nothing is always reviewed, whatever is set here:
 * that is the one failure a model cannot be asked about, because the question
 * is asked before the work exists.
 */
export interface ReviewConfig {
  /** Consult the decision model about a complex task's changes. */
  onComplex: boolean;
  /** Also consult about simple tasks that edited at least this many files. 0 = off. */
  simpleMinFiles: number;
  /**
   * How sure a "no" must be before it is believed (max(p, 1-p)). Below this the
   * answer is doubtful and the review happens anyway; 0.7 is deliberately
   * stricter than the effort threshold, which would accept a coin flip.
   */
  confidence: number;
}

/** A model in pi's decision catalog, as the router uses it. */
export interface ClassifierModel {
  provider: string;
  id: string;
  api?: string;
  baseUrl?: string;
  name?: string;
}

export interface RegistryModel {
  provider: string;
  id: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  maxTokens?: number;
  /** USD per million tokens, as Pi's catalog declares it. */
  cost?: Pricing;
  thinkingLevelMap?: Record<string, string | null>;
  /** Pi's own getSupportedThinkingLevels result, precomputed at the host boundary. */
  thinkingLevels?: readonly ThinkingLevel[];
}

export interface ModelRegistryLike {
  find?: (provider: string, modelId: string) => RegistryModel | undefined;
  complete?: (model: any, context: any, options?: any) => Promise<any>;
  getAll?: () => RegistryModel[];
  getAvailable?: () => RegistryModel[];
  getModelsOfType?: (type: any, provider?: any) => readonly RegistryModel[];
  getAvailableOfType?: (type: any, provider?: any, options?: any) => Promise<readonly RegistryModel[]>;
  classify?: (model: any, context: any, options?: any) => Promise<ClassifierResultLike>;
  hasConfiguredAuth?: (model: RegistryModel) => boolean;
}

/** The subset of pi's ClassifierResult the router reads. */
export interface ClassifierResultLike {
  answers: Record<string, unknown>;
  stopReason: string;
  errorMessage?: string;
  model?: string;
}
