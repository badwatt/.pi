/**
 * autorouter — per-role token accounting (pure, no pi imports).
 *
 * One task is two roles spending two budgets, and every model switch forfeits
 * the prompt cache. Neither is visible in the transcript, so the router adds it
 * up as it goes. Keeping it pure is what makes the line testable without a host.
 *
 * Money comes from Pi, not from a price table of our own: each response carries
 * `cost.total` already priced from the model's catalog entry. The baseline —
 * "what would this task have cost with no router" — prices the same tokens at
 * the boss model's rate, because that is the model the user would have picked
 * for everything.
 */

import type { Pricing } from "./types.js";

export type LedgerRole = "boss" | "worker" | "reviewer" | "other";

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
  roles: { boss: emptyTotals(), worker: emptyTotals(), reviewer: emptyTotals(), other: emptyTotals() },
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

/**
 * A dollar amount that stays readable at both ends: a task costs cents, an
 * hour of routing can cost units, and "$0.00" hides the difference.
 */
const usd = (n: number): string =>
  n >= 1 ? `$${n.toFixed(2)}` : n >= 0.01 ? `$${n.toFixed(3)}` : `$${n.toFixed(4)}`;

/** One compact line: only the roles that ran, then switches and decisions. */
export function formatLedger(ledger: Ledger, baselinePricing?: Pricing | null): string {
  const parts: string[] = [];
  let spent = 0;
  for (const role of ["boss", "worker", "reviewer", "other"] as const) {
    const totals = ledger.roles[role];
    if (totals.messages === 0) continue;
    spent += totals.cost;
    const money = totals.cost > 0 ? ` ${usd(totals.cost)}` : "";
    parts.push(`${role} ${short(totals.input)} in/${short(totals.output)} out${money}`);
  }
  parts.push(`switches ${ledger.switches}`);
  parts.push(`decisions ${ledger.decisions}`);
  if (spent > 0) {
    parts.push(`cost ${usd(spent)}`);
    const baseline = baselineCost(ledger, baselinePricing);
    if (baseline !== null && baseline > 0) {
      const saved = baseline - spent;
      parts.push(`baseline ${usd(baseline)}`);
      parts.push(
        saved >= 0
          ? `saved ${usd(saved)} (${Math.round((saved / baseline) * 100)}%)`
          : `over baseline ${usd(-saved)}`,
      );
    }
  }
  return parts.join(" · ");
}

/**
 * What the same tokens would have cost on one model — the boss's, i.e. running
 * every turn on the model the user would otherwise have chosen.
 *
 * Pricing is USD per million tokens; the four counters come from the same usage
 * reports the roles were added up from, so the two sides of the subtraction
 * always describe the same traffic. null when no price is known: a made-up
 * baseline is worse than none.
 */
export function baselineCost(ledger: Ledger, pricing: Pricing | null | undefined): number | null {
  if (!pricing) return null;
  const input = pricing.input ?? 0;
  const output = pricing.output ?? 0;
  const cacheRead = pricing.cacheRead ?? 0;
  const cacheWrite = pricing.cacheWrite ?? 0;
  let total = 0;
  for (const role of ["boss", "worker", "reviewer", "other"] as const) {
    const totals = ledger.roles[role];
    total +=
      (totals.input * input +
        totals.output * output +
        totals.cacheRead * cacheRead +
        totals.cacheWrite * cacheWrite) /
      1_000_000;
  }
  return total;
}
