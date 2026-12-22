/** Provider ordering, labels and account-value formatting shared by the selector and footer. */
import type { ProviderKey } from "./core.js";
import { formatFinancialAmount, type AccountBalance, type AccountSpend } from "./core.js";

export const PROVIDERS: readonly ProviderKey[] = [
  "codex",
  "claude",
  "zai",
  "zai-cn",
  "kimi",
  "minimax",
  "minimax-cn",
  "openrouter",
  "deepseek",
  "moonshot",
  "moonshot-cn",
  "baseten",
  "vercel",
  "fireworks",
  "xai",
  "opencode-go",
  "ollama-cloud",
  "radius",
];

export const PROVIDER_LABELS: Record<ProviderKey, string> = {
  codex: "Codex",
  claude: "Claude",
  zai: "ZAI Coding Plan (Global)",
  "zai-cn": "ZAI Coding Plan (China)",
  kimi: "Kimi For Coding",
  minimax: "MiniMax Coding Plan (Global)",
  "minimax-cn": "MiniMax Coding Plan (China)",
  openrouter: "OpenRouter",
  deepseek: "DeepSeek",
  moonshot: "Moonshot/Kimi API (Global)",
  "moonshot-cn": "Moonshot/Kimi API (China)",
  baseten: "Baseten",
  vercel: "Vercel AI Gateway",
  fireworks: "Fireworks",
  xai: "xAI",
  "opencode-go": "OpenCode Go",
  "ollama-cloud": "Ollama Cloud",
  radius: "Radius",
};

export function formatAccountBalance(balance: AccountBalance): string {
  return `${balance.label} · ${formatFinancialAmount(balance.amount, balance.unit)}`;
}

export function formatAccountSpend(spend: AccountSpend): string {
  const values = [
    spend.daily === undefined ? undefined : `today ${formatFinancialAmount(spend.daily, spend.unit)}`,
    spend.weekly === undefined ? undefined : `week ${formatFinancialAmount(spend.weekly, spend.unit)}`,
    spend.monthly === undefined ? undefined : `month ${formatFinancialAmount(spend.monthly, spend.unit)}`,
  ].filter((value): value is string => Boolean(value));
  if (values.length === 0 && spend.lifetime !== undefined) {
    values.push(`lifetime ${formatFinancialAmount(spend.lifetime, spend.unit)}`);
  }
  return `Spent · ${values.join(" · ")}`;
}
