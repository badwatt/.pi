/**
 * autorouter — per-role token accounting (pure, no pi imports).
 *
 * One task is two roles spending two budgets, and every model switch forfeits
 * the prompt cache. Neither is visible in the transcript, so the router adds it
 * up as it goes. Keeping it pure is what makes the line testable without a host.
 */

export type LedgerRole = "boss" | "worker" | "other";

export interface RoleTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: number;
  /** Responses counted for this role, so an unused role is not printed. */
  messages: number;
}

export interface Ledger {
  roles: Record<LedgerRole, RoleTotals>;
  /** Model switches: every one of them lost the prompt cache. */
  switches: number;
  /** Decision-model calls, the price of routing at all. */
  decisions: number;
}

const emptyTotals = (): RoleTotals => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: 0,
  messages: 0,
});

export const emptyLedger = (): Ledger => ({
  roles: { boss: emptyTotals(), worker: emptyTotals(), other: emptyTotals() },
  switches: 0,
  decisions: 0,
});

/** Add one reported number, ignoring anything missing, NaN or infinite. */
const add = (target: RoleTotals, field: keyof RoleTotals, value: unknown): void => {
  if (typeof value === "number" && Number.isFinite(value)) target[field] += value;
};

/** Attribute one response's usage to a role. */
export function recordUsage(ledger: Ledger, role: LedgerRole, usage: unknown): void {
  if (!usage || typeof usage !== "object") return;
  const totals = ledger.roles[role] ?? ledger.roles.other;
  const report = usage as Record<string, unknown>;
  totals.messages += 1;
  add(totals, "input", report["input"]);
  add(totals, "output", report["output"]);
  add(totals, "cacheRead", report["cacheRead"]);
  add(totals, "cacheWrite", report["cacheWrite"]);
  add(totals, "totalTokens", report["totalTokens"]);
  const cost = report["cost"];
  if (cost && typeof cost === "object") add(totals, "cost", (cost as Record<string, unknown>)["total"]);
}

export function noteSwitch(ledger: Ledger): void {
  ledger.switches += 1;
}

export function noteDecision(ledger: Ledger): void {
  ledger.decisions += 1;
}

/** 12345 → "12.3k", 40000 → "40k", 1_500_000 → "1.5M", 999 → "999". */
const trim = (value: number): string => {
  const fixed = value.toFixed(1);
  return fixed.endsWith(".0") ? fixed.slice(0, -2) : fixed;
};

const short = (n: number): string =>
  n >= 1_000_000 ? `${trim(n / 1_000_000)}M` : n >= 1000 ? `${trim(n / 1000)}k` : `${Math.round(n)}`;

/** One compact line: only the roles that actually ran, then switches and decisions. */
export function formatLedger(ledger: Ledger): string {
  const parts: string[] = [];
  for (const role of ["boss", "worker", "other"] as const) {
    const totals = ledger.roles[role];
    if (totals.messages === 0) continue;
    parts.push(`${role} ${short(totals.input)} in/${short(totals.output)} out`);
  }
  parts.push(`switches ${ledger.switches}`);
  parts.push(`decisions ${ledger.decisions}`);
  return parts.join(" · ");
}
