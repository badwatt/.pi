/**
 * autorouter — the four tools the router adds to a run.
 *
 * Each is an exit from the phase that is running: the boss delegates, answers or
 * asks the user; the worker asks the boss. They share one deps object so this
 * file holds no state of its own — every call reads the live phase and the
 * current chains.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  ANSWER_TOOL,
  ASK_BOSS_TOOL,
  ASK_TOOL,
  HANDOFF_TOOL,
} from "./prompts.js";
import {
  handoffToWork,
  markAnswered,
  markAskedUser,
  startBossQuestion,
  type AutoState,
} from "./phases.js";
import type { RoleModel } from "./types.js";

/** Everything a tool needs from the router, read live (the phase changes per request). */
export interface ToolDeps {
  readonly state: AutoState;
  log(message: string): void;
  updateStatus(ctx: any): void;
  resolveRole(role: "boss" | "worker", ctx: any, skip?: string): RoleModel | null;
  /**
   * The model for a review turn. `configured: true` with `model: null` means a
   * `reviewer` chain was configured but nothing in it can answer.
   */
  resolveReviewer(ctx: any, skip?: string): { model: RoleModel | null; configured: boolean };
  switchRole(role: RoleModel | null, ctx: any, tools: string[]): Promise<boolean>;
  bossToolSet(): string[];
  workerToolSet(): string[];
}

export function registerTools(pi: ExtensionAPI, deps: ToolDeps): void {
  pi.registerTool({
    name: HANDOFF_TOOL,
    label: "Delegate to worker",
    description:
      "Hand the current task to the worker model, which has the write tools. Use it once, on its own, with a self-contained task.",
    promptSnippet: "Hand the task to the worker model (write access lives there)",
    promptGuidelines: [
      `Use ${HANDOFF_TOOL} when the work needs files changed or commands run: the boss cannot do either.`,
    ],
    // Never part of the session's baseline: the boss set adds it explicitly.
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Self-contained task: goal, constraints, acceptance, files, out of scope.",
        },
      },
      required: ["task"],
    } as never,
    async execute(_toolCallId: string, params: { task?: string }, _signal: unknown, _onUpdate: unknown, ctx: any) {
      try {
        const task = typeof params?.task === "string" ? params.task.trim() : "";
        if (!task) {
          return { content: [{ type: "text", text: "delegate_to_worker needs a non-empty task." }], isError: true };
        }
        if (deps.state.phase !== "plan" && deps.state.phase !== "review") {
          return { content: [{ type: "text", text: "Not in a boss phase: nothing to delegate." }], isError: true };
        }
        const worker = deps.resolveRole("worker", ctx);
        if (!worker) {
          return {
            content: [{ type: "text", text: "No worker model is available (check the chain and its auth)." }],
            isError: true,
          };
        }
        if (!(await deps.switchRole(worker, ctx, deps.workerToolSet()))) {
          return {
            content: [{ type: "text", text: `Could not switch to ${worker.provider}/${worker.modelId}.` }],
            isError: true,
          };
        }
        handoffToWork(deps.state, worker, task);
        deps.updateStatus(ctx);
        deps.log(`handoff → ${worker.provider}/${worker.modelId} (${task.length} chars)`);
        return {
          content: [
            {
              type: "text",
              text:
                `Handed off. You are now the WORKER (${worker.provider}/${worker.modelId}) with write access. ` +
                "Implement the task above and verify it.",
            },
          ],
          details: { worker: `${worker.provider}/${worker.modelId}` },
        };
      } catch (err) {
        // A tool that throws is an uncaughtException too.
        return {
          content: [
            { type: "text", text: `delegate_to_worker failed: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    },
  } as never);

  pi.registerTool({
    name: ANSWER_TOOL,
    label: "Answer without code",
    description:
      "End a boss turn when the request needs no code change: a question, an explanation, a review, or a decision already made. State the answer in plain text, then call this.",
    promptSnippet: "Close the turn when no code change is needed",
    promptGuidelines: [
      `Use ${ANSWER_TOOL} instead of ${HANDOFF_TOOL} when the request needs no code change, so the run knows the boss is finished.`,
    ],
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "Short reason no code change is needed (e.g. \"answered a question\").",
        },
      },
      required: [],
    } as never,
    async execute(_toolCallId: string, params: { reason?: string }, _signal: unknown, _onUpdate: unknown) {
      markAnswered(deps.state);
      deps.log(`boss answered without code (${params?.reason ?? "no reason"})`);
      return {
        content: [{ type: "text", text: "Noted: no code change needed. Your answer above is final." }],
      };
    },
  } as never);

  pi.registerTool({
    name: ASK_TOOL,
    label: "Ask the user",
    description:
      "End the turn to ask the user something only they can answer (which environment, which design, a missing constraint). Write the question in plain text, then call this. The turn ends and the user replies.",
    promptSnippet: "Ask the user and stop, when only they can settle something",
    promptGuidelines: [
      `Use ${ASK_TOOL} instead of guessing: a question handed to the worker is a question nobody answers.`,
    ],
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {},
      required: [],
    } as never,
    async execute() {
      markAskedUser(deps.state);
      deps.log("boss asked the user — waiting for an answer, not handing off");
      return {
        content: [{ type: "text", text: "Noted: your question is now with the user. The turn ends here." }],
      };
    },
  } as never);

  pi.registerTool({
    name: ASK_BOSS_TOOL,
    label: "Ask the boss",
    description:
      "Ask the boss model to decide something you should not settle alone: an ambiguity, a risky design choice, a missing constraint. It answers and you continue. Bounded per task; do not use it for progress reports.",
    promptSnippet: "Ask the boss to decide something before you proceed",
    promptGuidelines: [
      `Use ${ASK_BOSS_TOOL} for a decision that changes the work and that the task does not settle, not for status updates.`,
    ],
    defaultActive: false,
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "Self-contained question: the context, the options, and what you already tried.",
        },
      },
      required: ["question"],
    } as never,
    async execute(_toolCallId: string, params: { question?: string }, _signal: unknown, _onUpdate: unknown, ctx: any) {
      try {
        const question = typeof params?.question === "string" ? params.question.trim() : "";
        if (!question) {
          return { content: [{ type: "text", text: "ask_boss needs a non-empty question." }], isError: true };
        }
        if (deps.state.phase !== "work") {
          return { content: [{ type: "text", text: "Not in the worker phase: nothing to ask." }], isError: true };
        }
        if (deps.state.askedBoss >= deps.state.maxAskBoss) {
          return {
            content: [
              {
                type: "text",
                text: `No boss questions left this task (${deps.state.maxAskBoss}). Decide yourself and say what you chose.`,
              },
            ],
          };
        }
        const choice = deps.resolveReviewer(ctx);
        const boss = choice.model;
        if (!boss) {
          if (choice.configured) {
            // The reviewer cannot answer: keep the worker moving instead of
            // starting a boss turn on the model the user excluded.
            deps.state.reviewSkipped = true;
            deps.log("reviewer unavailable — worker decides alone");
            return {
              content: [{ type: "text", text: "Reviewer unavailable; decide yourself and say what you chose." }],
            };
          }
          return {
            content: [{ type: "text", text: "No boss model is available (check the chain and its auth)." }],
            isError: true,
          };
        }
        if (!(await deps.switchRole(boss, ctx, deps.bossToolSet()))) {
          return {
            content: [{ type: "text", text: `Could not switch to ${boss.provider}/${boss.modelId}.` }],
            isError: true,
          };
        }
        if (!startBossQuestion(deps.state, boss, question)) {
          return { content: [{ type: "text", text: "Could not raise the question; decide yourself." }], isError: true };
        }
        deps.updateStatus(ctx);
        deps.log(`worker question → ${boss.provider}/${boss.modelId} (${question.length} chars)`);
        return {
          content: [
            {
              type: "text",
              text: `Question sent to the boss (${boss.provider}/${boss.modelId}). Its answer comes back as your corrected task.`,
            },
          ],
          details: { boss: `${boss.provider}/${boss.modelId}` },
        };
      } catch (err) {
        return {
          content: [
            { type: "text", text: `ask_boss failed: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        };
      }
    },
  } as never);
}
