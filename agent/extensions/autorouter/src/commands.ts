/**
 * autorouter — the `/autorouter` command and its configuration menu.
 *
 * No arguments opens the menu (the equivalent of `/router config`); the
 * subcommands cover the everyday edits without leaving the keyboard. Model
 * entries are checked against the registry before they are saved, so a typo
 * cannot silently bench a chain.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { saveConfig } from "./config.js";
import { piThinkingLevels } from "./effort-pi.js";
import { isPiDefault, PI_DEFAULT, type PiDefaults } from "./pi-default.js";
import { describeState } from "./status.js";
import { formatLedger, type Ledger } from "./ledger.js";
import { formatAccuracy, accuracyHint, type Accuracy } from "./accuracy.js";
import { createConfigMenu } from "./tui/menu.js";
import { pickableModels, promoteRef, setChainModels } from "./tui/menu-model.js";
import { reviewerConflicts, sharedModels, unresolvedModels } from "./validate.js";
import type { AutoConfig, ClassifierModel, ModelRegistryLike, Pricing, RegistryModel } from "./types.js";
import type { AutoState } from "./phases.js";

/** The live router, read and written through the accessors so nothing goes stale. */
export interface CommandDeps {
  get config(): AutoConfig;
  set config(config: AutoConfig);
  get configPath(): string;
  get statusBar(): boolean;
  set statusBar(on: boolean);
  get log(): boolean;
  set log(on: boolean);
  get state(): AutoState;
  get ledger(): Ledger;
  /** Whether the effort verdicts held up, per session. */
  get accuracy(): Accuracy;
  get piDefaults(): PiDefaults | null;
  /** Drop every cooldown and every sticky failure: the chains start over. */
  resetFailover(): void;
  registry(ctx: any): ModelRegistryLike | undefined;
  /** Price list of the model this task would have run on without the router. */
  baselinePricing(ctx: any): Pricing | null;
  updateStatus(ctx: any): void;
  finishTask(ctx: any): Promise<void>;
}

/** Warn about a configuration that will misbehave, without blocking the change. */
function reportChecks(ctx: any, config: AutoConfig, reg: ModelRegistryLike | undefined): void {
  const shared = sharedModels(config);
  if (shared.length > 0) {
    ctx.ui.notify(
      `autorouter: ⚠ shared boss/worker model: ${shared.join(", ")} — that model writes as the worker`,
      "warning",
    );
  }
  const selfReview = reviewerConflicts(config);
  if (selfReview.length > 0) {
    ctx.ui.notify(
      `autorouter: ⚠ reviewer shares a model with boss or worker: ${selfReview.join(", ")} — it reviews its own work`,
      "warning",
    );
  }
  const missing = [
    ...unresolvedModels(config.boss?.models, reg?.find),
    ...unresolvedModels(config.worker?.models, reg?.find),
    ...unresolvedModels(config.reviewer?.models, reg?.find),
  ];
  if (missing.length > 0) {
    ctx.ui.notify(`autorouter: ⚠ not in this session's catalog: ${[...new Set(missing)].sort().join(", ")}`, "warning");
  }
}

export function registerCommand(pi: ExtensionAPI, deps: CommandDeps): void {
  const saveAndApply = async (ctx: any): Promise<void> => {
    if (deps.configPath) await saveConfig(deps.config, deps.configPath).catch(() => undefined);
    deps.statusBar = deps.config.ux.statusBar;
    deps.log = deps.config.ux.log;
    deps.updateStatus(ctx);
  };

  const setEnabled = async (enabled: boolean, ctx: any): Promise<void> => {
    deps.config.enabled = enabled;
    if (!enabled) await deps.finishTask(ctx);
    await saveAndApply(ctx);
    ctx.ui.notify(`autorouter: ${deps.config.enabled ? "on" : "off"}`, "info");
  };

  pi.registerShortcut("ctrl+shift+r", {
    description: "Toggle autorouter",
    handler: async (ctx: any) => setEnabled(!deps.config.enabled, ctx),
  });

  /** Whether the session's catalog knows this model. The alias resolves later. */
  const knownModel = (ctx: any, provider: string, model: string): boolean => {
    if (isPiDefault({ provider, model })) return true;
    try {
      return !!deps.registry(ctx)?.find?.(provider, model);
    } catch {
      return false;
    }
  };

  async function openMenu(ctx: any): Promise<void> {
    if (ctx.mode !== "tui") {
      ctx.ui.notify(
        "autorouter: the configuration menu needs the TUI. Use /autorouter status, on, off, boss <p/m>, worker <p/m>, reviewer <p/m>.",
        "info",
      );
      return;
    }
    const reg = deps.registry(ctx);
    const available: RegistryModel[] = (() => {
      try {
        return pickableModels([...(reg?.getAvailable?.() ?? reg?.getAll?.() ?? [])].map((model) => ({
          ...model,
          thinkingLevels: piThinkingLevels(model),
        })));
      } catch {
        return [];
      }
    })();
    // The alias stays a distinct chain entry, but its effort choices come from
    // the physical Pi default model currently configured in this session.
    const defaultModel: RegistryModel | undefined = (() => {
      try {
        return deps.piDefaults ? reg?.find?.(deps.piDefaults.provider, deps.piDefaults.model) : undefined;
      } catch {
        return undefined;
      }
    })();
    const models: RegistryModel[] = [
      {
        provider: PI_DEFAULT.provider,
        id: PI_DEFAULT.model,
        thinkingLevels: piThinkingLevels(defaultModel),
      },
      ...available,
    ];
    const classifiers: ClassifierModel[] = await (async () => {
      try {
        if (typeof reg?.getAvailableOfType === "function") {
          return pickableModels([...(await reg.getAvailableOfType("classifier"))] as ClassifierModel[]);
        }
        return pickableModels([...(reg?.getModelsOfType?.("classifier") ?? [])] as ClassifierModel[]);
      } catch {
        return [];
      }
    })();

    const saved = await ctx.ui.custom<AutoConfig | null>(
      (tui: any, theme: any, keybindings: any, done: (v: AutoConfig | null) => void) =>
        createConfigMenu({
          config: deps.config,
          models,
          classifiers,
          theme,
          tui,
          keybindings,
          onSave: (config) => done(config),
          onCancel: () => done(null),
        }),
    );
    if (!saved) return;
    deps.config = saved;
    deps.statusBar = saved.ux.statusBar;
    deps.log = saved.ux.log;
    if (deps.configPath) await saveConfig(saved, deps.configPath).catch(() => undefined);
    deps.updateStatus(ctx);
    ctx.ui.notify(`autorouter: configuration saved to ${deps.configPath}`, "info");
    reportChecks(ctx, saved, reg);
  }

  pi.registerCommand("autorouter", {
    description: "autorouter: configuration menu (no args), status, on/off, boss/model, worker/model, reset, cancel",
    getArgumentCompletions: (prefix: string) => {
      const cmds = ["config", "status", "on", "off", "boss", "worker", "reset", "cancel"].filter((c) => c.startsWith(prefix.trim()));
      return cmds.length ? cmds.map((c) => ({ value: c, label: c })) : null;
    },
    handler: async (args: string, ctx: any) => {
      const raw = args.trim();
      const [cmd, ...rest] = raw.split(/\s+/);
      const arg = (cmd ?? "").toLowerCase();

      if (!arg || arg === "config" || arg === "menu") {
        await openMenu(ctx);
        return;
      }
      if (arg === "status") {
        const boss = deps.config.boss.models.map((m) => `${m.provider}/${m.model}`).join(", ") || "(none)";
        const worker = deps.config.worker.models.map((m) => `${m.provider}/${m.model}`).join(", ") || "(none)";
        const reviewer = deps.config.reviewer?.models?.length
          ? deps.config.reviewer.models.map((m) => `${m.provider}/${m.model}`).join(", ")
          : null;
        const shared = sharedModels(deps.config);
        const selfReview = reviewerConflicts(deps.config);
        const ratio = formatAccuracy(deps.accuracy);
        const hint = accuracyHint(deps.accuracy);
        ctx.ui.notify(
          `autorouter: ${deps.config.enabled ? "on" : "off"} · boss: ${boss} · worker: ${worker}` +
            (reviewer ? ` · reviewer: ${reviewer}` : "") +
            `\n${describeState(deps.state)}\n${formatLedger(deps.ledger, deps.baselinePricing(ctx))}` +
            (ratio ? `\n${ratio}` : "") +
            (hint ? `\n💡 ${hint}` : "") +
            (shared.length > 0
              ? `\n⚠ shared boss/worker model: ${shared.join(", ")} — that model writes as the worker`
              : "") +
            (selfReview.length > 0
              ? `\n⚠ reviewer shares a model with boss or worker: ${selfReview.join(", ")} — it reviews its own work`
              : ""),
          shared.length > 0 || selfReview.length > 0 ? "warning" : "info",
        );
        return;
      }
      if (arg === "on" || arg === "off") {
        await setEnabled(arg === "on", ctx);
        return;
      }
      if (arg === "reset") {
        // The way back without `/reload`: a model dropped by a failover stays
        // dropped for the session, so the user needs an escape that does not cost
        // them the conversation.
        deps.resetFailover();
        deps.updateStatus(ctx);
        deps.log("chains reset — every cooldown and sticky failure cleared");
        ctx.ui.notify("autorouter: chains reset — every model is eligible again", "info");
        return;
      }
      if (arg === "cancel") {
        // The parked task is only visible through its effect, so give the user
        // an explicit way to abandon it after an abort or a boss question.
        if (deps.state.pendingTask === null) {
          ctx.ui.notify("autorouter: no parked task to discard", "info");
          return;
        }
        deps.state.pendingTask = null;
        deps.state.plan = null;
        await deps.finishTask(ctx);
        ctx.ui.notify("autorouter: parked task discarded", "info");
        return;
      }
      if (arg === "boss" || arg === "worker" || arg === "reviewer") {
        const ref = rest[0] ?? "";
        const [provider, ...modelParts] = ref.split("/");
        const model = modelParts.join("/");
        if (!provider || !model) {
          ctx.ui.notify(`autorouter: usage /autorouter ${arg} <provider/model>`, "warning");
          return;
        }
        if (!knownModel(ctx, provider, model)) {
          ctx.ui.notify(`autorouter: ${provider}/${model} is not a model this session can use`, "warning");
          return;
        }
        // `reviewer` is optional, so writing it goes through setChainModels:
        // the key only exists while it has models.
        const models = arg === "reviewer"
          ? promoteRef(deps.config.reviewer?.models ?? [], provider, model)
          : promoteRef(deps.config[arg].models, provider, model);
        setChainModels(deps.config, arg, models);
        await saveAndApply(ctx);
        ctx.ui.notify(`autorouter: ${arg} chain starts with ${provider}/${model}`, "info");
        return;
      }
      ctx.ui.notify("autorouter: usage /autorouter [status|on|off|cancel|boss <p/m>|worker <p/m>|reviewer <p/m>]", "info");
    },
  });
}
