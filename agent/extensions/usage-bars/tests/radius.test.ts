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

test("the balance becomes a gauge of what is left, with the money in front of it", () => {
  const usage = extractRadiusBalance(live);
  assert.ok(usage);
  // `available` is credit minus what in-flight requests already hold: 8.72 of 9.81 held.
  assert.equal(usage.balanceGauge?.percent, 89);
  assert.equal(usage.balanceGauge?.label, "$8.72");
  // A prepaid balance has no period, so no lanes.
  assert.equal(usage.sessionHidden, true);
  assert.equal(usage.weeklyHidden, true);
  // And no "Available" label: the amount says it.
  assert.equal(usage.accountBalance, undefined);
  assert.match(usage.notice ?? "", /^Credit 9\.81/);
  assert.match(usage.notice ?? "", /reserved 1\.09$/);
});

test("a balance with nothing reserved says so by staying quiet", () => {
  const usage = extractRadiusBalance({ balance: { credit_balance: 4, reserved: 0, available: 4 } });
  assert.equal(usage?.balanceGauge?.percent, 100, "nothing spent is a full bar");
  assert.equal(usage?.balanceGauge?.label, "$4.00");
  assert.equal(usage?.notice, "Credit 4.00");
  // A payload with no balance at all is rejected, not drawn as zero.
  assert.equal(extractRadiusBalance({ ok: true }), null);
  assert.equal(extractRadiusBalance(null), null);
});

test("the fill is remaining credit, and a spent account is an empty bar", () => {
  const spent = extractRadiusBalance({ balance: { credit_balance: 10, reserved: 0, available: 0 } });
  assert.equal(spent?.balanceGauge?.percent, 0, "nothing left is an empty bar, not a full one");
  // Half spent is half a bar — the number the gauge has to answer at a glance.
  const half = extractRadiusBalance({ balance: { credit_balance: 10, reserved: 0, available: 5 } });
  assert.equal(half?.balanceGauge?.percent, 50);
  // No credit ceiling means no ratio to draw; a full bar is the safe reading, not a red one.
  const unknown = extractRadiusBalance({ balance: { available: 3 } });
  assert.equal(unknown?.balanceGauge?.percent, 100);
  assert.equal(unknown?.balanceGauge?.label, "$3.00");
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
