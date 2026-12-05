/**
 * autorouter — shared shapes.
 *
 * Two roles, one session: the boss plans and (on failure) reviews; the worker
 * implements. A decision model picks which role starts the turn.
 */

export type Phase = "idle" | "plan" | "work" | "review";

/** What the classifier decided for this user turn. */
export type Effort = "direct" | "plan";

export interface ModelRef {
  provider: string;
  model: string;
  priority: number;
}

/** A resolved model that can drive the session. */
export interface RoleModel {
  provider: string;
  modelId: string;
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
  routing: {
    classifier: ClassifierConfig;
    /** Below this the verdict is treated as uncertain, and plans. */
    minConfidence: number;
    /** Worker → review cycles before the boss's answer is final. */
    maxRounds: number;
  };
  ux: { statusBar: boolean; toast: boolean; log: boolean };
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
}

export interface ModelRegistryLike {
  find?: (provider: string, modelId: string) => RegistryModel | undefined;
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
