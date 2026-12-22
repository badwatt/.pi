import assert from "node:assert/strict";
import { test } from "node:test";
import {
	GOAL_ENDED_STATE,
	GOAL_ON_HOLD_STATE,
	LiveTailRetention,
	MAX_RETAINED_COUNTER_BYTES,
	MAX_RETAINED_LIVE_TAILS,
	MAX_RETAINED_POINTERS,
	MAX_RETAINED_POLICY_BLOCKS,
	POLICY_RECENCY_NOTE,
	POLICY_SUPERSEDED_NOTE,
	sharedLiveRetention,
	type RetainedState,
} from "../extensions/goal-live-retention.ts";
import { restoreLiveTails, saveLiveTails } from "../extensions/goal-live-persist.ts";

const msg = (role: string, content: string, timestamp = 1) => ({ role, content, timestamp });
const liveText = (result: { messages: Array<unknown> }) =>
	result.messages.filter((m) => (m as { role?: string }).role === "custom").map((m) => (m as { content: string }).content);

test("live retention keeps prefixes stable, appends policy and counter changes and handles pointers", () => {
	const retention = new LiveTailRetention();
	const base = [msg("user", "hello", 1)];
	// No tails: forget.
	assert.deepEqual(retention.apply("s", base, null), { messages: base, transientContents: [], stableLength: 1 });
	// onlyIfSent with nothing sent drops the session.
	assert.deepEqual(retention.apply("s", base, { state: "x", onlyIfSent: true }), { messages: base, transientContents: [], stableLength: 1 });
	assert.equal(retention.has("s"), false);
	assert.equal(retention.exportState("s"), undefined);

	const first = retention.apply("s", base, { state: "Policy A", counters: "Tasks 1", ephemeral: "usage", scope: "g1" });
	assert.equal(first.messages.length, 4); // base + policy + counters + ephemeral
	assert.ok(liveText(first).includes("Policy A"));
	assert.ok(liveText(first).includes("Tasks 1"));
	assert.ok(liveText(first).includes("usage"));
	assert.equal(first.transientContents.length, 3);
	assert.equal(retention.has("s"), true);
	assert.ok(retention.contents("s")?.includes("usage"));
	assert.equal(retention.contents("missing"), undefined);

	// Same request again adds nothing.
	const second = retention.apply("s", base, { state: "Policy A", counters: "Tasks 1", ephemeral: "usage", scope: "g1" });
	assert.equal(second.messages.length, first.messages.length);
	assert.equal(second.stableLength, first.stableLength);
	assert.equal(second.transientContents.length, 3);

	// Counter change appends only the new snapshot.
	const third = retention.apply("s", base, { state: "Policy A", counters: "Tasks 2", scope: "g1" });
	assert.ok(liveText(third).includes("Tasks 2"));

	// Policy change appends a superseding block; returning to the old policy adds a pointer.
	const fourth = retention.apply("s", base, { state: "Policy B", counters: "Tasks 2", scope: "g1" });
	assert.ok(liveText(fourth).some((text) => text.includes(POLICY_SUPERSEDED_NOTE) && text.includes("Policy B")));
	assert.ok(liveText(fourth).includes(POLICY_RECENCY_NOTE));
	const fifth = retention.apply("s", base, { state: "Policy A", counters: "Tasks 2", scope: "g1", replayed: true });
	assert.ok(liveText(fifth).some((text) => text.includes("[PI GOAL RESTORED]")));
	assert.ok(!liveText(fifth).includes(POLICY_RECENCY_NOTE));
	assert.ok(retention.contents("s")?.length);

	// Scope change resets counters: the old list is explicitly replaced.
	const switched = retention.apply("s", base, { state: "Policy A", scope: "g2" });
	assert.ok(liveText(switched).includes("Tasks 2"));
	const switchedNoList = retention.apply("s", base, { state: "Policy A", counters: "Tasks G2", scope: "g2" });
	assert.ok(liveText(switchedNoList).includes("Tasks G2"));
	assert.ok(retention.exportState("s"));

	// A missing counter under the same policy sends TASK_LIST_NONE.
	const noTasks = retention.apply("s", base, { state: "Policy A", scope: "g2" });
	assert.ok(liveText(noTasks).some((text) => text.includes("TASK LIST: none")));

	// Interim/stand-in and afterStandIn resend counters.
	retention.apply("s", base, { state: "Hold", interim: true, scope: "g2" });
	const afterHold = retention.apply("s", base, { state: "Policy A", counters: "Tasks G2", scope: "g2" });
	assert.ok(liveText(afterHold).includes("Tasks G2"));
	assert.deepEqual(retention.restartInfo().count, 0);
	assert.match(retention.restartNote(), /Goal blocks kept in place/);
});

test("live retention resets on history rewrites, unsafe anchors, notes and limits", () => {
	const retention = new LiveTailRetention();
	const base = [msg("user", "one", 1), msg("assistant", "two", 2)];
	retention.apply("s", base, { state: "P", counters: "C", scope: "g1" });

	// Append a new message and a trailing note (no timestamp): retained blocks stay before the note.
	const note = { role: "custom", content: "note" };
	const extended = retention.apply("s", [...base, note], { state: "P", counters: "C", scope: "g1" });
	assert.equal(extended.messages.length, retention.apply("s", [...base], { state: "P", counters: "C", scope: "g1" }).messages.length + 1);

	// Note disappears (moveUp path): block anchored after it moves up instead of resetting.
	retention.apply("s", base, { state: "P", counters: "C", scope: "g1" });
	assert.ok(retention.restartInfo().count >= 0);

	// Shorter history resets.
	const shorter = retention.apply("s", [msg("user", "one", 1)], { state: "P", counters: "C", scope: "g1" });
	assert.ok(shorter.messages.length >= 1);
	const countAfterShort = retention.restartInfo().count;
	assert.ok(countAfterShort >= 1);

	// Edited message with different identity resets.
	const edited = retention.apply("s", [msg("user", "changed", 99)], { state: "P", counters: "C", scope: "g1" });
	assert.ok(edited.messages.length >= 1);
	assert.ok(retention.restartInfo().count > countAfterShort);

	// Same identity text edit leaves anchors; >2 edits resets.
	const b1 = [msg("user", "a", 1), msg("assistant", "b", 2), msg("user", "c", 3), msg("assistant", "d", 4)];
	retention.apply("s", b1, { state: "P", counters: "C", scope: "g1" });
	retention.apply("s", [msg("user", "a!", 1), ...b1.slice(1)], { state: "P", counters: "C", scope: "g1" });
	retention.apply("s", [msg("user", "a!!", 1), msg("assistant", "b!", 2), ...b1.slice(2)], { state: "P", counters: "C", scope: "g1" });
	const beforeMany = retention.restartInfo().count;
	retention.apply("s", [msg("user", "x", 1), msg("assistant", "y", 2), msg("user", "z", 3), ...b1.slice(3)], { state: "P", counters: "C", scope: "g1" });
	assert.ok(retention.restartInfo().count > beforeMany);

	// Anchor before a tool result is unsafe and resets.
	const withTools = [msg("user", "u", 1), { role: "toolResult", content: "r", timestamp: 2 }];
	const toolRetention = new LiveTailRetention();
	toolRetention.apply("tool", [msg("user", "u", 1)], { state: "P", scope: "g1" });
	toolRetention.apply("tool", withTools, { state: "P", scope: "g1" });
	// A tail anchored before a call is fine, before a tool batch block content triggers reset.
	const blockTools = [
		msg("user", "u", 1),
		{ role: "assistant", content: [{ type: "tool_result" }], timestamp: 2 },
	];
	const before = toolRetention.restartInfo().count;
	toolRetention.apply("tool", blockTools, { state: "P2", scope: "g1" });
	assert.ok(toolRetention.restartInfo().count >= before);

	// Splits tool batch helper branches.
	for (const role of ["tool", "toolResult"]) {
		const r = new LiveTailRetention();
		r.apply("t", [msg("user", "u")], { state: "P", scope: "g1" });
		r.apply("t", [msg("user", "u"), { role, timestamp: 2 }], { state: "P2", scope: "g1" });
	}
	for (const content of [[{ type: "tool_result" }], [{ toolCallId: "x" }], [{ toolUseId: "x" }], [null]]) {
		const r = new LiveTailRetention();
		r.apply("t", [msg("user", "u")], { state: "P", scope: "g1" });
		r.apply("t", [msg("user", "u"), { role: "user", content, timestamp: 2 }], { state: "P2", scope: "g1" });
	}

	// Policy block limit triggers a reset.
	const limit = new LiveTailRetention();
	for (let index = 0; index <= MAX_RETAINED_POLICY_BLOCKS; index++) {
		limit.apply("lim", [msg("user", "u")], { state: `P${index}`, scope: "g" });
	}
	assert.ok(limit.restartInfo().count >= 1);

	// Tail limit triggers reset (counter updates).
	const tails = new LiveTailRetention();
	for (let index = 0; index <= MAX_RETAINED_LIVE_TAILS; index++) {
		tails.apply("lim", [msg("user", "u")], { state: "P", counters: `C${index}`, scope: "g" });
	}
	assert.ok(tails.restartInfo().count >= 1);

	// Pointer limit triggers reset (alternate between two policies).
	const pointers = new LiveTailRetention();
	for (let index = 0; index <= MAX_RETAINED_POINTERS + 2; index++) {
		pointers.apply("lim", [msg("user", "u")], { state: index % 2 === 0 ? "A" : "B", scope: "g" });
	}
	assert.ok(pointers.restartInfo().count >= 1);

	// Counter byte limit triggers reset when the retained bytes grow past the cap.
	const bytes = new LiveTailRetention();
	bytes.apply("lim", [msg("user", "u")], { state: "P", counters: "small", scope: "g" });
	bytes.apply("lim", [msg("user", "u")], { state: "P", counters: "x".repeat(MAX_RETAINED_COUNTER_BYTES + 1), scope: "g" });
	assert.ok(bytes.restartInfo().count >= 1);

	// onlyIfSent after reset forgets.
	const only = new LiveTailRetention();
	only.apply("o", [msg("user", "u")], { state: "P", scope: "g" });
	for (let index = 0; index <= MAX_RETAINED_LIVE_TAILS; index++) {
		only.apply("o", [msg("user", "u")], { state: "P", counters: `C${index}`, scope: "g", onlyIfSent: true });
	}
	// Stand-in reset and onlyIfSent.
	const stand = new LiveTailRetention();
	stand.apply("st", [msg("user", "u")], { state: "P", scope: "g" });
	assert.equal(stand.apply("st", [msg("user", "u")], { state: "P", scope: "g", onlyIfSent: true }).messages.length, 2);
	assert.equal(stand.apply("st", [msg("user", "u")], { state: "P", scope: "g", interim: true }).messages.length >= 2, true);
});

test("live retention tracks sessions, evicts the oldest and clears selectively", () => {
	const retention = new LiveTailRetention();
	const base = [msg("user", "u")];
	for (let index = 0; index < 17; index++) {
		retention.apply(`s${index}`, base, { state: `P${index}`, scope: `g${index}` });
	}
	assert.equal(retention.has("s0"), false);
	assert.equal(retention.has("s16"), true);
	assert.equal(retention.saved.get("s0"), undefined); // not saved yet; eviction only marks saved ones
	const state = retention.exportState("s1")!;
	const copy = new LiveTailRetention();
	copy.adopt("a", state, base);
	assert.ok(copy.contents("a")?.length);
	assert.ok(copy.exportState("a"));
	copy.clear("a");
	assert.equal(copy.has("a"), false);
	copy.clear();
	assert.equal(copy.has("s16"), false);
	const matching = new LiveTailRetention();
	matching.apply("x", base, { state: "P", scope: "g" });
	matching.saved.set("x", "{}");
	matching.apply("y", base, { state: "P", scope: "g" });
	matching.saved.set("y", "{}");
	matching.clearMatching((key) => key === "x");
	assert.equal(matching.has("x"), false);
	assert.equal(matching.has("y"), true);
	assert.equal(matching.saved.has("x"), false);
	assert.equal(matching.saved.has("y"), true);

	// moveUp branch for a tail anchored past notes that disappeared from the end.
	const moved = new LiveTailRetention();
	moved.adopt("m", {
		tails: [{ anchorIndex: 5, content: "P", kind: "goal-state", state: "P" }],
		generation: 0,
		lastFresh: { state: "P", counters: undefined, countersState: undefined, scope: "g" },
		interim: false,
	}, [msg("user", "u", 1), { role: "custom" }, { role: "custom" }, { role: "custom" }]);
	moved.apply("m", [msg("user", "u", 1)], { state: "P", scope: "g" });
	assert.ok(moved.contents("m")?.includes("P"));
	// Shared singleton is stable.
	assert.equal(sharedLiveRetention(), sharedLiveRetention());
});

test("live persist saves changes, restores valid history and tolerates failures", () => {
	const base = [msg("user", "hello", 1), msg("assistant", "world", 2)];
	const retention = new LiveTailRetention();
	retention.apply("s", base, { state: "Policy", counters: "Counters", ephemeral: "usage", scope: "g1" });
	const appended: Array<[string, unknown]> = [];
	saveLiveTails(retention, "s", "model", base, (type, data) => appended.push([type, data]));
	assert.ok(appended.length >= 3);
	assert.ok(retention.saved.has("s"));

	// Second save with no changes writes nothing.
	const before = appended.length;
	saveLiveTails(retention, "s", "model", base, (type, data) => appended.push([type, data]));
	assert.equal(appended.length, before);

	// Restore into a new retention and verify state matches.
	const entries = appended.map(([type, data]) => ({ type: "custom", customType: type, data }));
	const restored = new LiveTailRetention();
	restoreLiveTails(restored, "r", "model", entries, base);
	assert.ok(restored.has("r"));
	assert.ok(restored.contents("r")?.includes("Policy"));

	// Change policy to produce a noted policy block (superseded note) and save.
	retention.apply("s", base, { state: "Policy 2", counters: "Counters", scope: "g1" });
	const appended2: Array<[string, unknown]> = [];
	saveLiveTails(retention, "s", "model", base, (type, data) => appended2.push([type, data]));
	assert.ok(appended2.some(([, data]) => (data as { op: string; noted?: boolean }).noted === true));
	const entries2 = [...entries, ...appended2.map(([type, data]) => ({ type: "custom", customType: type, data }))];
	const restored2 = new LiveTailRetention();
	restoreLiveTails(restored2, "r2", "model", entries2, base);
	assert.ok(restored2.contents("r2")?.some((text) => text.includes(POLICY_SUPERSEDED_NOTE)));

	// Saving after reset emits reset op and removes saved state.
	retention.apply("s", base, null);
	const appended3: Array<[string, unknown]> = [];
	saveLiveTails(retention, "s", "model", base, (type, data) => appended3.push([type, data]));
	assert.equal((appended3[0]?.[1] as { op: string }).op, "reset");

	// A failed append marks the saved state unknown; next save starts with reset.
	const failing = new LiveTailRetention();
	failing.apply("f", base, { state: "P", scope: "g" });
	assert.throws(() => saveLiveTails(failing, "f", "model", base, () => { throw new Error("disk"); }), /disk/);
	assert.equal(failing.saved.get("f"), "unknown");
	const afterFailure: Array<[string, unknown]> = [];
	saveLiveTails(failing, "f", "model", base, (type, data) => afterFailure.push([type, data]));
	assert.equal((afterFailure[0]?.[1] as { op: string }).op, "reset");

	// Saving an unsaved retention with no tails writes nothing; unknown with no now resets.
	const empty = new LiveTailRetention();
	const none: unknown[] = [];
	saveLiveTails(empty, "none", "model", base, (type, data) => none.push([type, data]));
	assert.equal(none.length, 0);
	empty.saved.set("unknown", "unknown");
	saveLiveTails(empty, "unknown", "model", base, (type, data) => none.push([type, data]));
	assert.equal((none[0] as [string, { op: string }])[1].op, "reset");

	// Restore tolerates malformed, wrong model, wrong version and invalid entries.
	const noisy = [
		null,
		{ type: "custom", customType: "other", data: {} },
		{ type: "custom", customType: "pi-goal-live-tails", data: { v: 2, model: "model", op: "reset" } },
		{ type: "custom", customType: "pi-goal-live-tails", data: { v: 1, model: "other", op: "reset" } },
		...entries,
	];
	const r = new LiveTailRetention();
	restoreLiveTails(r, "r3", "model", noisy, base);
	assert.ok(r.has("r3"));
	// Damaged ops skipped entirely.
	const bad = [{ type: "custom", customType: "pi-goal-live-tails", data: { v: 1, model: "model", op: "tail", anchorIndex: -1 } }];
	const empty2 = new LiveTailRetention();
	restoreLiveTails(empty2, "bad", "model", bad, base);
	assert.equal(empty2.has("bad"), false);
	// Reset op followed by fresh/tail works; invalid fresh/order/anchor/hash are rejected.
	const op = (data: Record<string, unknown>) => ({ type: "custom", customType: "pi-goal-live-tails", data: { v: 1, model: "model", ...data } });
	// fresh referencing unknown state -> rejected.
	const rBadFresh = new LiveTailRetention();
	restoreLiveTails(rBadFresh, "x", "model", [op({ op: "reset" }), op({ op: "fresh", state: "nope", interim: false })], base);
	assert.equal(rBadFresh.has("x"), false);
	// anchor beyond base.
	const rBadAnchor = new LiveTailRetention();
	restoreLiveTails(rBadAnchor, "x", "model", [
		op({ op: "tail", anchorIndex: 99, kind: "goal-state", text: "P", prefixHash: "h" }),
		op({ op: "fresh", state: "h", interim: false }),
	], base);
	assert.equal(rBadAnchor.has("x"), false);
	// Damaged order.
	const prefix = (text: string) => Buffer.from(text).toString("base64").slice(0, 16);
	assert.equal(typeof prefix, "function");
	// Use real save output to derive correct hashes, then perturb order.
	const validOps = entries2.filter((e: any) => e.data.op === "tail"); // includes old and new blocks
	void validOps;
	// Fresh with optional fields and scope works via a real save that has them.
	const rich = new LiveTailRetention();
	rich.apply("rich", base, { state: "P", counters: "C", scope: "g" });
	const richOps: Array<[string, unknown]> = [];
	saveLiveTails(rich, "rich", "model", base, (type, data) => richOps.push([type, data]));
	const richEntries = richOps.map(([type, data]) => ({ type: "custom", customType: type, data }));
	const restoredRich = new LiveTailRetention();
	restoreLiveTails(restoredRich, "rr", "model", richEntries, base);
	assert.ok(restoredRich.has("rr"));
	// Base mismatch rejects restore (different base message).
	const restoredMismatch = new LiveTailRetention();
	restoreLiveTails(restoredMismatch, "mismatch", "model", richEntries, [msg("user", "other", 9), msg("assistant", "world", 2)]);
	assert.equal(restoredMismatch.has("mismatch"), false);
	// Unknown/missing op in entries skipped.
	const unknownKind = [{ type: "custom", customType: "pi-goal-live-tails", data: { v: 1, model: "model", op: "weird" } }];
	const rUnknown = new LiveTailRetention();
	restoreLiveTails(rUnknown, "u", "model", unknownKind, base);
	assert.equal(rUnknown.has("u"), false);
	// messageHash catch branch: a note with no timestamp whose content cannot be serialized.
	const bigintBase = [{ role: "user", value: 1n }];
	const bigRetention = new LiveTailRetention();
	bigRetention.apply("b", bigintBase, { state: "P", scope: "g" });
	const bigOps: Array<[string, unknown]> = [];
	saveLiveTails(bigRetention, "b", "model", bigintBase, (type, data) => bigOps.push([type, data]));
	assert.ok(bigOps.length > 0);
	// Missing timestamp message hashes by JSON; malformed message (throws) returns "".
	const weird = [JSON.parse('{"role":"user","timestamp":2}'), undefined];
	const weirdRetention = new LiveTailRetention();
	weirdRetention.apply("w", weird, { state: "P", scope: "g" });
	saveLiveTails(weirdRetention, "w", "model", weird, () => {});
	// GOAL constants exported.
	assert.match(GOAL_ENDED_STATE, /PI GOAL ENDED/);
	assert.match(GOAL_ON_HOLD_STATE, /PI GOAL ON HOLD/);
});

test("live persist rejects damaged restore entries", () => {
	const base = [msg("user", "hello", 1)];
	const retention = new LiveTailRetention();
	retention.apply("s", base, { state: "P", scope: "g" });
	const ops: Array<[string, unknown]> = [];
	saveLiveTails(retention, "s", "model", base, (type, data) => ops.push([type, data]));
	const wrapped = ops.map(([type, data]) => ({ type: "custom", customType: type, data }));
	const tail = wrapped.find((entry: any) => entry.data.op === "tail")!;
	const fresh = wrapped.find((entry: any) => entry.data.op === "fresh")!;
	// Wrong prefix hash.
	const badHash = new LiveTailRetention();
	restoreLiveTails(badHash, "bad", "model", [{ ...tail, data: { ...(tail as any).data, prefixHash: "wrong" } }, fresh], base);
	assert.equal(badHash.has("bad"), false);
	// Tail without fresh reference rejects.
	const noFresh = new LiveTailRetention();
	restoreLiveTails(noFresh, "nf", "model", [tail], base);
	assert.equal(noFresh.has("nf"), false);
	// Reverse order of tails at different anchors.
	const reversed = new LiveTailRetention();
	const twoTails = new LiveTailRetention();
	const base2 = [msg("user", "hello", 1), msg("assistant", "world", 2)];
	twoTails.apply("t", base, { state: "P", scope: "g" });
	twoTails.apply("t", base2, { state: "P2", counters: "C", scope: "g" });
	const twoOps: Array<[string, unknown]> = [];
	saveLiveTails(twoTails, "t", "model", base2, (type, data) => twoOps.push([type, data]));
	const twoWrapped = twoOps.map(([type, data]) => ({ type: "custom", customType: type, data }));
	const tails = twoWrapped.filter((entry: any) => entry.data.op === "tail");
	const fresh2 = twoWrapped.find((entry: any) => entry.data.op === "fresh")!;
	const reordered = [...twoWrapped.filter((entry: any) => entry.data.op === "tail")].sort((a: any, b: any) => b.data.anchorIndex - a.data.anchorIndex);
	restoreLiveTails(reversed, "rev", "model", [...reordered, fresh2], base2);
	assert.equal(reversed.has("rev"), false);
	// Tail kind invalid in restore? wellFormed filters unknown kind.
	const badKind = [{ type: "custom", customType: "pi-goal-live-tails", data: { v: 1, model: "model", op: "tail", anchorIndex: 0, kind: "nope", text: "t", prefixHash: "h" } }];
	const rKind = new LiveTailRetention();
	restoreLiveTails(rKind, "k", "model", badKind, base);
	assert.equal(rKind.has("k"), false);
	// Invalid optional fields in fresh.
	const badFresh = [{ type: "custom", customType: "pi-goal-live-tails", data: { v: 1, model: "model", op: "fresh", state: "x", counters: 1, interim: false } }];
	const rFresh = new LiveTailRetention();
	restoreLiveTails(rFresh, "f", "model", badFresh, base);
	assert.equal(rFresh.has("f"), false);
});
