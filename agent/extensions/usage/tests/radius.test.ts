/**
 * Radius: a prepaid balance, read in two steps (organizations, then billing/balance).
 *
 * Shapes come from the live API contract at radius.pi.dev/v1/meta/operations/billing.balance.read;
 * the values here are recorded, never fetched.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_RADIUS_ORGANIZATIONS_ENDPOINT,
  detectProvider,
  extractRadiusBalance,
  extractRadiusBudgetGauge,
  extractRadiusOrganization,
  providerToPiProviderId,
  resolveUsageEndpoints,
} from "../core.ts";

const orgs = { organizations: [{ id: "org_abc", name: "AZAMA", slug: "azama" }] };
const live = {
  ok: true,
  currency: "USD",
  balance: { credit_balance: 9.814, reserved: 1.094, available: 8.7196, updated_at: "2026-12-11T09:03:44.412Z" },
};

test("the organization is discovered from the credential", () => {
  assert.equal(extractRadiusOrganization(orgs), "org_abc");
  assert.equal(extractRadiusOrganization({ organizations: [] }), null);
  assert.equal(extractRadiusOrganization({}), null);
  assert.equal(extractRadiusOrganization(null), null);
});

test("the balance is money, and no bar: the endpoint gives no denominator", () => {
  const usage = extractRadiusBalance(live);
  assert.ok(usage);
  // `credit - available` is 1.09, which the payload also calls `reserved`: that is money held
  // by in-flight requests, not money spent. A percentage needs a limit, so there is no bar.
  assert.equal(usage.balanceGauge, undefined);
  // Bare money: no label, so no stray separator, and compacted to cents.
  assert.deepEqual(usage.balanceMoney, { amount: 8.7196, unit: "USD" });
  assert.equal(usage.accountBalance, undefined, "a labelled row would print \" · $8.7196\"");
  // A prepaid balance has no period, so no lanes.
  assert.equal(usage.sessionHidden, true);
  assert.equal(usage.weeklyHidden, true);
  assert.match(usage.notice ?? "", /^Credit 9\.81/);
  assert.match(usage.notice ?? "", /reserved 1\.09$/);
});

test("a balance with nothing reserved says so by staying quiet", () => {
  const usage = extractRadiusBalance({ balance: { credit_balance: 4, reserved: 0, available: 4 } });
  assert.equal(usage?.notice, "Credit 4.00");
  assert.equal(usage?.balanceMoney?.amount, 4);
  // A payload with no balance at all is rejected, not drawn as zero.
  assert.equal(extractRadiusBalance({ ok: true }), null);
  assert.equal(extractRadiusBalance(null), null);
});

test("a budget is what turns the money into a bar, and it fills as the budget is spent", () => {
  const budget = (used: number, limit: number, period = "month", enabled = true) => ({
    overview: {
      budgets: [{
        budget: { id: "b1", name: "monthly", enabled, group: null },
        limits: [{ period, perMember: null, shared: { limit, used, resetAt: "2027-01-01T00:00:00Z" } }],
      }],
    },
  });
  const half = extractRadiusBudgetGauge(budget(10, 20), Date.parse("2026-12-11T00:00:00Z"));
  assert.equal(half?.percent, 50);
  assert.match(half?.note ?? "", /^Budget monthly \$10\.00\/\$20\.00 per month/);
  // Spent out is a full bar, untouched is empty — the same direction as every lane here.
  assert.equal(extractRadiusBudgetGauge(budget(20, 20))?.percent, 100);
  assert.equal(extractRadiusBudgetGauge(budget(0, 20))?.percent, 0);
  // No budget, a disabled one, or a zero limit: no bar, because there is nothing to measure.
  assert.equal(extractRadiusBudgetGauge({ overview: { budgets: [] } }), null);
  assert.equal(extractRadiusBudgetGauge(budget(5, 20, "month", false)), null);
  assert.equal(extractRadiusBudgetGauge(budget(5, 0)), null);
  assert.equal(extractRadiusBudgetGauge({}), null);
});

test("with several budgets the fullest one is the one shown", () => {
  const payload = {
    overview: {
      budgets: [
        { budget: { id: "a", name: "loose", enabled: true, group: null },
          limits: [{ period: "month", perMember: null, shared: { limit: 100, used: 10, resetAt: null } }] },
        { budget: { id: "b", name: "tight", enabled: true, group: null },
          limits: [{ period: "month", perMember: null, shared: { limit: 20, used: 15, resetAt: null } }] },
      ],
    },
  };
  const gauge = extractRadiusBudgetGauge(payload);
  assert.equal(gauge?.percent, 75);
  assert.match(gauge?.note ?? "", /tight/);
});

test("detection needs the provider id and radius.pi.dev", () => {
  assert.equal(detectProvider({ provider: "radius", baseUrl: "https://radius.pi.dev/v1" }), "radius");
  assert.equal(detectProvider({ provider: "radius", baseUrl: "https://proxy.internal/v1" }), null);
  assert.equal(providerToPiProviderId("radius"), "radius");
});

test("the endpoint is the organization list, and can be redirected", () => {
  assert.equal(DEFAULT_RADIUS_ORGANIZATIONS_ENDPOINT, "https://radius.pi.dev/v1/organizations");
  assert.equal(resolveUsageEndpoints({}).radius, DEFAULT_RADIUS_ORGANIZATIONS_ENDPOINT);
  assert.equal(
    resolveUsageEndpoints({ PI_RADIUS_USAGE_ENDPOINT: "https://mirror.example/v1/organizations" }).radius,
    "https://mirror.example/v1/organizations",
  );
});
