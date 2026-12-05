import { readFileSync } from "node:fs";
import type { ModelRef } from "./types.js";

export const piDefault = { provider: "pi", id: "defaultModel" } as const;

export const isPiDefault = (provider: string, model: string): boolean =>
  provider === piDefault.provider && model === piDefault.id;

export const resolveDefaults = (refs: ModelRef[], settingsPath: string): ModelRef[] => {
  if (!refs.some(ref => isPiDefault(ref.provider, ref.model))) return refs;
  const settings = (() => {
    try { return JSON.parse(readFileSync(settingsPath, "utf8")); }
    catch { return null; }
  })();
  return refs.flatMap(ref => {
    if (!isPiDefault(ref.provider, ref.model)) return [ref];
    const { defaultProvider, defaultModel } = settings ?? {};
    return typeof defaultProvider === "string" && defaultProvider && typeof defaultModel === "string" && defaultModel
      ? [{ ...ref, provider: defaultProvider, model: defaultModel }] : [];
  });
};
