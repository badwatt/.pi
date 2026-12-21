/**
 * Unit tests for custom-footer/format.ts (pure helpers).
 *
 * Run with: node --test agent/extensions/custom-footer/format.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@mariozechner/pi-coding-agent";
import {
  contextPercentColor,
  formatElapsed,
  outputTokens,
  otherStatuses,
  memoryMark,
  usageStatuses,
  barGap,
  renderModel,
  renderTokenStats,
  renderTopBar,
  renderRule,
  LEAN_CTX_MARK,
  isWebToolName,
  WEB_MARK,
  BRANCH_MARK,
  renderBranch,
  contextBar,
  displayPercent,
  resolveModel,
  shortenCwd,
  thinkingColor,
} from "./format.ts";

const theme = { fg: (color: string, text: string) => `[${color}:${text}]` } as unknown as Theme;

test("formatElapsed", () => {
  assert.equal(formatElapsed(0), "0ms");
  assert.equal(formatElapsed(999), "999ms");
  assert.equal(formatElapsed(1000), "1s");
  assert.equal(formatElapsed(59_000), "59s");
  assert.equal(formatElapsed(60_000), "1m");
  assert.equal(formatElapsed(61_000), "1m1s");
  assert.equal(formatElapsed(3_600_000), "1h");
  assert.equal(formatElapsed(3_660_000), "1h1m");
});

test("resolveModel merges current with fallback", () => {
  assert.deepEqual(resolveModel({ id: "m" }, null), { id: "m", provider: undefined });
  assert.deepEqual(resolveModel(null, { id: "f", provider: "p" }), { id: "f", provider: "p" });
  assert.deepEqual(resolveModel({ id: "m" }, { id: "f", provider: "p" }), { id: "m", provider: "p" });
  assert.deepEqual(resolveModel(null, null), { id: "no-model", provider: undefined });
});

test("the branch segment shows the Nerd Font mark, by codepoint", () => {
  // U+E0A0: a single character from the Private Use Area, so it is asserted by
  // codepoint. The emoji and `⎇` were both wrong for different reasons.
  assert.equal(BRANCH_MARK, String.fromCodePoint(0xe0a0));
  assert.equal(renderBranch(theme, "main"), `[accent:${BRANCH_MARK} main]`);
});

test("shortenCwd keeps the last two segments", () => {
  assert.equal(shortenCwd("/home/user/project"), "user/project");
  assert.equal(shortenCwd("/a"), "/a");
  assert.equal(shortenCwd("a/b"), "a/b");
  assert.equal(shortenCwd("/a/b/c"), "b/c");
});

test("contextPercentColor thresholds match gentle-shell: amber at 80, red at 95", () => {
  assert.equal(contextPercentColor(0), "success");
  assert.equal(contextPercentColor(79), "success");
  assert.equal(contextPercentColor(80), "warning");
  assert.equal(contextPercentColor(94), "warning");
  assert.equal(contextPercentColor(95), "error");
  assert.equal(contextPercentColor(100), "error");
});

test("thinkingColor", () => {
  assert.equal(thinkingColor("high"), "warning");
  assert.equal(thinkingColor("medium"), "accent");
  assert.equal(thinkingColor("low"), "dim");
  assert.equal(thinkingColor("off"), "muted");
  assert.equal(thinkingColor("unknown"), "muted");
});

test("outputTokens normalizes non-finite and missing values", () => {
  assert.equal(outputTokens({ output: 5 }), 5);
  assert.equal(outputTokens({ output: "3" }), 3);
  assert.equal(outputTokens({ output: "nope" }), 0);
  assert.equal(outputTokens(undefined), 0);
});

test("the rule takes Pi's separator colour, which follows the thinking level", () => {
  // Pi exposes the mapping it uses for the lines around the editor; asking for it is
  // the only way the rule cannot drift from them (measured 4/6/5/13 across levels).
  const seen: string[] = [];
  const borderTheme = {
    fg: (color: string, text: string) => `[${color}:${text}]`,
    getThinkingBorderColor: (level: string) => (text: string) => {
      seen.push(level);
      return `[border:${level}:${text}]`;
    },
  } as unknown as Theme;
  assert.equal(renderRule(borderTheme, 3, "high"), "[border:high:───]");
  const throwingTheme = {
    fg: (color: string, text: string) => `[${color}:${text}]`,
    getThinkingBorderColor: () => {
      throw new Error("broken theme");
    },
  } as unknown as Theme;
  assert.equal(renderRule(throwingTheme, 3, "high"), "[accent:───]");
  assert.deepEqual(seen, ["high"]);
  // A theme without that hook still draws a full-width rule instead of nothing.
  assert.equal(renderRule(theme, 3, "high"), "[accent:───]");
  assert.equal(renderRule(theme, 0, "off"), "[accent:]");
});

test("renderModel with and without provider", () => {
  assert.equal(renderModel(theme, { id: "gpt", provider: "openai" }, "medium"), "[accent:◆] [dim:openai][dim:/][accent:gpt]");
  assert.equal(renderModel(theme, { id: "gpt" }, "off"), "[muted:◆] [accent:gpt]");
});

test("renderTokenStats is the gentle-shell gauge: label, bar, gap, percentage", () => {
  assert.equal(renderTokenStats(theme, 95), "[error:ctx ▰▰▰▰▰▰▰▰  95%]");
  assert.equal(renderTokenStats(theme, 80), "[warning:ctx ▰▰▰▰▰▰▱▱  80%]");
  assert.equal(renderTokenStats(theme, 50), "[success:ctx ▰▰▰▰▱▱▱▱  50%]");
  // The gap after the bar is wider than the one after the label on purpose: the
  // block glyphs are double-width in most terminals and a single space vanished.
  assert.match(renderTokenStats(theme, 50), /▱  \d{1,3}%\]$/);
});

test("renderTokenStats clamps the percentage to what the gauge can show", () => {
  // A real run rendered `318%` when the estimate overshot the window; the gauge was
  // already clamped, so the number follows it instead of looking broken.
  assert.equal(displayPercent(318), "100%");
  assert.equal(displayPercent(-5), "0%");
  assert.equal(displayPercent(Number.NaN), "0%");
  assert.equal(displayPercent(45.6), "46%");
  assert.match(renderTokenStats(theme, 318), / 100%\]$/);
});

test("contextBar fills in proportion, and never the wrong length", () => {
  // The shape gentle-shell uses: eight cells, rounded.
  assert.equal(contextBar(0), "▱▱▱▱▱▱▱▱");
  assert.equal(contextBar(45), "▰▰▰▰▱▱▱▱");
  assert.equal(contextBar(100), "▰▰▰▰▰▰▰▰");
  // `0/0 0%` is what an empty session shows: the gauge must not claim room used.
  assert.equal(contextBar(Number.NaN), "▱▱▱▱▱▱▱▱");
  // An estimate that overshoots cannot draw nine cells.
  assert.equal(contextBar(150), "▰▰▰▰▰▰▰▰");
  assert.equal(contextBar(-5), "▱▱▱▱▱▱▱▱");
  assert.equal(contextBar(50, 4), "▰▰▱▱");
});

test("otherStatuses keeps what extensions publish and drops the ignored keys", () => {
  const entries: [string, string][] = [
    ["mcp", "2 servers"],
    ["ollama-usage", "5h ▕███████░░░▏ 72%"],
    ["empty", "  "],
  ];
  assert.deepEqual(otherStatuses(entries), [{ text: "2 servers", color: "dim" }]);
  assert.deepEqual(otherStatuses([["mcp", "2 servers"]]), [{ text: "2 servers", color: "dim" }]);
  assert.deepEqual(otherStatuses([["ollama-usage", "x"]]), []);
});

test("the memory mark is its emoji, and the colour is the state", () => {
  // The plugin publishes these two strings; the word said twice what a colour
  // says once, and took more room than every other status together.
  assert.equal(memoryMark(theme, "🧠 agentmemory"), "[accent:🧠]");
  assert.equal(memoryMark(theme, "🧠 agentmemory off"), "");
  // A marker-only value is left alone; nothing published draws nothing.
  assert.equal(memoryMark(theme, "🧠"), "[accent:🧠]");
  assert.equal(memoryMark(theme, undefined), "");
  assert.equal(memoryMark(theme, "   "), "");
  // "off" means the plugin is there but its daemon is not: no mark at all. A dim one was
  // indistinguishable from the healthy one on a terminal with a colour emoji font.
  assert.equal(memoryMark(theme, "🧠 agentmemory off"), "");
});

test("the top bar packs its marks leftwards, in a fixed order", () => {
  // brain > compass > feather, and an absent mark takes no room: the next one moves
  // into its place rather than leaving a hole.
  assert.equal(renderTopBar(theme, { usages: [] }, 30).trim(), "");

  const all = renderTopBar(
    theme,
    { memory: "🧠 agentmemory", web: true, leanCtx: true, usages: [] },
    60,
  );
  assert.match(
    all,
    new RegExp(`^\\[accent:🧠\\] \\[accent:${WEB_MARK}\\] \\[accent:${LEAN_CTX_MARK}\\] *$`),
    "the compass sits between the brain and the feather",
  );

  // The compass is momentary: no web call in flight means no mark, and the feather
  // takes the column next to the brain.
  const idle = renderTopBar(theme, { memory: "🧠 agentmemory", leanCtx: true, usages: [] }, 40);
  assert.match(idle, new RegExp(`^\\[accent:🧠\\] \\[accent:${LEAN_CTX_MARK}\\] *$`));

  // No brain: the compass takes the first column instead of leaving a hole.
  const onlyWeb = renderTopBar(theme, { web: true, usages: [] }, 20);
  assert.match(onlyWeb, new RegExp(`^\\[accent:${WEB_MARK}\\] *$`));

  // No brain: the feather takes the first column instead of leaving a hole.
  const onlyLean = renderTopBar(theme, { leanCtx: true, usages: [] }, 20);
  assert.match(onlyLean, new RegExp(`^\\[accent:${LEAN_CTX_MARK}\\] *$`));

  // The memory mark keeps its own state: published off means no mark at all.
  const off = renderTopBar(theme, { memory: "🧠 agentmemory off", leanCtx: true, usages: [] }, 20);
  assert.ok(off.startsWith(`[accent:${LEAN_CTX_MARK}]`), "an off memory leaves the feather first");
});

test("only web search and fetch tool names turn the compass", () => {
  for (const name of ["web_search", "fetch_content", "source_check", "mcp__radius__tools_webSearch_run"]) {
    assert.equal(isWebToolName(name), true, name);
  }
  // A name that merely contains "search" is not a web call: `ctx_search` and a
  // repo-code search run locally and must not turn the compass.
  for (const name of ["ctx_search", "search_code", "grep", "fetch_github", "", null, undefined]) {
    assert.equal(isWebToolName(name), false, String(name));
  }
});

test("the top row has no mark when memory is not working", () => {
  assert.equal(renderTopBar(theme, { usages: [] }, 20).trim(), "");
  assert.equal(renderTopBar(theme, { memory: "🧠 agentmemory off", usages: [] }, 20).trim(), "");
});

test("the top bar takes only the usage statuses it owns", () => {
  const entries: [string, string][] = [
    ["usage", "5h ▕████░░░░░░▏ 42%"],
    ["agentmemory", "🧠 agentmemory"],
    ["ollama-usage", "5h ▕███████░░░▏ 72%"],
    ["empty", "  "],
  ];
  // `ollama-usage` is the plugin's own bar. The vendored `usage` extension draws Ollama
  // Cloud now, so the key is ignored rather than shown twice.
  assert.deepEqual(usageStatuses(entries), ["5h ▕████░░░░░░▏ 42%"]);
  assert.deepEqual(usageStatuses([]), []);
  assert.deepEqual(usageStatuses([["mcp", "2 servers"]]), []);
  // Ignored means nowhere: the footer must not pick it up either.
  assert.deepEqual(
    otherStatuses([["ollama-usage", "5h ▕███████░░░▏ 72%"], ["mcp", "2 servers"]]),
    [{ text: "2 servers", color: "dim" }],
  );
});

test("the top bar puts memory left and usages against the right edge", () => {
  const bar = renderTopBar(theme, { memory: "🧠 agentmemory", usages: ["5h ▕███░░░░░░░▏ 42%"] }, 60);
  // The mark starts the line; the usages keep their own colour and end it.
  assert.match(bar, /^\[accent:🧠\] {3,}5h ▕/);
  assert.ok(bar.endsWith("42%"), "the gauge must sit at the right edge");
});

test("the top bar degrades to right-aligning the usages, and never to a broken gap", () => {
  // No memory plugin: the right half still sits against the edge.
  const alone = renderTopBar(theme, { usages: ["5h ▕█░░▏ 42%"] }, 40);
  assert.match(alone, /^ {2,}5h ▕/);
  assert.ok(alone.endsWith("42%"));
  // Narrower than its content: one space between the halves, never a negative pad.
  const tight = renderTopBar(theme, { memory: "🧠", usages: ["x".repeat(80)] }, 20);
  assert.equal(tight, `[accent:🧠] ${"x".repeat(80)}`);
  assert.equal(barGap(40, 60, 80), 1);
});
