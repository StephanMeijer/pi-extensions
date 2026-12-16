/**
 * plan-gates: GPT quality gates around pi-plan-mode, after oh-my-openagent's
 * final verification wave.
 *
 * - Before a submitted plan is reviewed, four GPT agents define the verification
 *   wave for it (F1 plan compliance, F2 code quality, F3 real manual QA, F4 scope
 *   and ideal-state fidelity), and the wave is appended to the plan. When the plan
 *   changes later, one GPT run updates the existing gates instead.
 * - A GPT reviewer then reviews the plan and sends serious findings back to the
 *   agent (/plan-review).
 * - After the agent implements the approved plan, four GPT reviewers check the work
 *   against F1–F4 in parallel and send gaps back to the agent, which fixes them or
 *   argues with evidence why not (/verify).
 *
 * Every GPT loop runs 5 automatic rounds, then asks the user before each extra one.
 * Settings last for the pi process; they reset to on at restart.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCompletionReview } from "./completion-review.ts";
import { registerPlanReview } from "./plan-review.ts";

export default function (pi: ExtensionAPI) {
	registerPlanReview(pi, { review: true, wave: true });
	registerCompletionReview(pi, { verify: true });
}
