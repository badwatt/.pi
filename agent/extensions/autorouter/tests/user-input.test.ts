import assert from "node:assert/strict";
import { test } from "node:test";
import { buildUserContext, isContinuation, mapUserNeed, resumeTask } from "../src/user-input.ts";

const answer = (probability: number) => ({
  stopReason: "stop",
  answers: { needs_user: { type: "bool", probability } },
});

test("the question carries the boss's message and uses true/false criteria", () => {
  const ctx = buildUserContext("deploy the service", "Si quieres, lo implemento.");
  assert.equal(ctx.questions.needs_user.type, "bool");
  // A bool question travels as `noul`, whose criteria are keyed by booleans.
  assert.deepEqual(Object.keys(ctx.questions.needs_user.criteria), ["true", "false"]);
  assert.equal(ctx.state.task, "deploy the service");
  assert.equal(ctx.state.boss_message, "Si quieres, lo implemento.");
});

test("a proposal awaiting a decision counts as needing the user", () => {
  assert.equal(mapUserNeed(answer(0.9), 0.7)?.needed, true);
  // No question mark involved: this is exactly what a text rule got wrong.
  assert.equal(mapUserNeed(answer(0.8), 0.7)?.needed, true);
});

test("only a confident no hands the message to the worker", () => {
  assert.equal(mapUserNeed(answer(0.05), 0.7)?.needed, false);
  // A doubtful no is not a no: 0.4 is only 60% confident, under the 0.7 bar.
  assert.equal(mapUserNeed(answer(0.4), 0.7)?.needed, true);
  // Exactly at the bar counts as confident enough (the rule is `decisive < bar`).
  assert.equal(mapUserNeed(answer(0.3), 0.7)?.needed, false);
});

test("a missing or unusable answer is treated as needing the user", () => {
  assert.equal(mapUserNeed(null, 0.7), null);
  assert.equal(mapUserNeed({ stopReason: "error", answers: {} }, 0.7), null);
  assert.equal(mapUserNeed({ stopReason: "stop", answers: {} }, 0.7), null);
  assert.equal(mapUserNeed({ stopReason: "stop", answers: { needs_user: { type: "refusal" } } }, 0.7), null);
});

test("the noul shape is accepted as well as probability", () => {
  assert.equal(mapUserNeed({ stopReason: "stop", answers: { needs_user: { noul: 0.9 } } }, 0.7)?.needed, true);
});

test("only a go-ahead resumes a parked task, not any short message", () => {
  for (const yes of ["adelante, hazlo", "sí", "ok", "dale"]) {
    assert.equal(isContinuation(yes), true, yes);
  }
  // A short NEW request is not a continuation.
  assert.equal(isContinuation("añade un test a foo.ts"), false);
  assert.equal(
    isContinuation("Explícame por qué el test de integración falla solo en CI y propón una solución"),
    false,
  );
});

test("a reply to a parked question travels WITH the parked task", () => {
  // The parked boss asked "Postgres or SQLite?"; the answer is the point.
  assert.equal(
    resumeTask("¿Postgres o SQLite?", "postgres"),
    "¿Postgres o SQLite?\n\nThe user replied:\npostgres",
  );
});

test("a bare go-ahead resumes the parked task on its own", () => {
  for (const reply of ["ok", "sí", "adelante", "do it"]) {
    assert.equal(resumeTask("Do the work", reply), "Do the work", reply);
  }
  // Whitespace-only adds nothing either.
  assert.equal(resumeTask("Do the work", "   "), "Do the work");
});

test("the parked task is trimmed, and an empty one still resumes", () => {
  assert.equal(resumeTask("  plan  ", "go"), "plan");
  assert.equal(resumeTask("", "postgres"), "\n\nThe user replied:\npostgres");
});

test("a go-ahead inside a longer reply does not swallow the rest", () => {
  // The approval token is there, but the reply carries the answer the boss
  // asked for; resuming the plan alone would drop it.
  for (const reply of [
    "ok, usa postgres",
    "si quieres usa postgres",
    "continúa con el paso 2",
    "yes but use postgres",
  ]) {
    assert.equal(isContinuation(reply), false, reply);
    assert.equal(resumeTask("PLAN", reply), `PLAN\n\nThe user replied:\n${reply}`, reply);
  }
});

test("a whole reply of go-ahead phrases is still a bare continuation", () => {
  for (const reply of ["ok", "sí", "adelante, hazlo", "ok, do it", "ok.", "DO IT!", "  go  "]) {
    assert.equal(isContinuation(reply), true, reply);
    assert.equal(resumeTask("Do the work", reply), "Do the work", reply);
  }
});

test("question punctuation or a meaningful symbol is content, not a bare go-ahead", () => {
  // A question mark is asking something, an inverted mark opens it, a backtick
  // quotes a term ("go" the language), and "+"/an emoji carry meaning.
  for (const reply of ["ok?", "¿sí?", "`go`", "ok + go", "ok 👍"]) {
    assert.equal(isContinuation(reply), false, reply);
    assert.equal(resumeTask("PLAN", reply), `PLAN\n\nThe user replied:\n${reply}`, reply);
  }
});
