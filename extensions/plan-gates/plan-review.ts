/**
 * Plan review: intercepts `plan_mode_complete` (pi-plan-mode's submit tool).
 *
 * 1. Four GPT agents define the final verification wave (F1–F4) for the plan, and
 *    the wave is appended to the plan (see verification-wave.ts).
 * 2. A GPT reviewer checks the plan, wave included, against the repository and
 *    blocks the submission with its findings when it asks for revisions.
 *
 * Fails open: if a step cannot run, the plan goes through with a warning. The user
 * still approves every plan.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { errorMessage, GPT_MODEL, GPT_THINKING, MAX_GPT_ROUNDS, parseJsonBlock, runGpt } from "./gpt.ts";
import { type Block, COMPLETE_TOOL, collectIntent, type Entry, isStandaloneCall } from "./session.ts";
import { ensureVerificationWave, hashText } from "./verification-wave.ts";

const REVIEW_TIMEOUT_MS = 5 * 60 * 1000;
const DRAFT_PATH_PATTERN = /[\\/]pi-plan-mode[\\/]drafts[\\/][0-9a-f-]{36}[\\/]plan\.md$/u;
const STATUS_KEY = "plan-review";

export interface PlanReviewSettings {
	review: boolean;
	wave: boolean;
}

type Severity = "blocker" | "major" | "minor";
interface Finding {
	severity: Severity;
	title: string;
	detail?: string;
	suggestion?: string;
}
interface Verdict {
	verdict: "approve" | "revise";
	findings: Finding[];
}
type LocatedPlan = { plan: string; key: string; draftPath?: string };

export function registerPlanReview(pi: ExtensionAPI, settings: PlanReviewSettings) {
	const rounds = new Map<string, number>();
	const approved = new Set<string>();

	pi.registerCommand("plan-review", {
		description: "Automatic GPT plan review: on, off, wave on, wave off, or status",
		handler: async (args, ctx) => {
			const words = args.trim().toLowerCase().split(/\s+/u).filter(Boolean);
			if (words.length === 1 && (words[0] === "on" || words[0] === "off")) settings.review = words[0] === "on";
			else if (words.length === 2 && words[0] === "wave" && (words[1] === "on" || words[1] === "off"))
				settings.wave = words[1] === "on";
			else if (words.length > 0 && !(words.length === 1 && words[0] === "status")) {
				ctx.ui.notify("Usage: /plan-review on|off|status, or /plan-review wave on|off", "warning");
				return;
			}
			ctx.ui.notify(
				`Plan review is ${settings.review ? "on" : "off"} (${GPT_MODEL}, ${GPT_THINKING} thinking, ${MAX_GPT_ROUNDS} automatic rounds, then asks before each extra round). Verification wave definition (F1–F4) is ${settings.wave ? "on" : "off"}.`,
				"info",
			);
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== COMPLETE_TOOL || (!settings.review && !settings.wave)) return;

		const branch = ctx.sessionManager.getBranch() as Entry[];
		// pi-plan-mode rejects calls that are not alone in their message; don't spend GPT on those.
		if (!isStandaloneCall(branch, event.toolCallId)) return;

		const input = event.input as Record<string, unknown>;
		const located = locatePlan(input, branch, ctx);
		if (!located) {
			ctx.ui.notify("Plan review skipped: could not find the plan text.", "warning");
			return;
		}
		const intent = collectIntent(branch);

		if (settings.wave) {
			ctx.ui.setStatus(STATUS_KEY, "defining verification wave…");
			try {
				const wave = await ensureVerificationWave(located.plan, intent, ctx.cwd, ctx.signal, (m) =>
					ctx.ui.notify(m, "info"),
				);
				if (wave.kind === "updated") {
					if (located.draftPath) writeFileSync(located.draftPath, wave.plan, "utf8");
					else input.plan = wave.plan;
					located.plan = wave.plan.trim();
					const note = wave.failed.length > 0 ? ` (not defined: ${wave.failed.join(", ")})` : "";
					ctx.ui.notify(`Verification wave F1–F4 added to the plan${note}.`, "info");
				} else if (wave.kind === "failed") {
					ctx.ui.notify(`Verification wave not added (${wave.reason}).`, "warning");
				}
			} catch (error) {
				if (ctx.signal?.aborted) return { block: true, reason: "Plan review was cancelled." };
				ctx.ui.notify(`Verification wave not added (${errorMessage(error)}).`, "warning");
			} finally {
				ctx.ui.setStatus(STATUS_KEY, undefined);
			}
		}

		if (!settings.review) return;
		const { plan, key } = located;
		const hash = hashText(plan);
		if (approved.has(hash)) return;

		const round = (rounds.get(key) ?? 0) + 1;
		if (round > MAX_GPT_ROUNDS) {
			const reviewAgain = "Review again";
			const choice = ctx.hasUI
				? await ctx.ui.select(`${GPT_MODEL} has reviewed this plan ${round - 1} times. Run review round ${round}?`, [
						reviewAgain,
						"Skip review and show me the plan",
					])
				: undefined;
			if (choice !== reviewAgain) {
				rounds.delete(key);
				ctx.ui.notify(`Plan review: stopped after ${round - 1} rounds; the plan goes to you unreviewed.`, "warning");
				return;
			}
		}
		ctx.ui.notify(`${GPT_MODEL} is reviewing the plan (round ${round})…`, "info");
		ctx.ui.setStatus(STATUS_KEY, "plan review running…");

		let verdict: Verdict;
		try {
			const output = await runGpt({
				prompt: buildPrompt(plan, intent),
				cwd: ctx.cwd,
				timeoutMs: REVIEW_TIMEOUT_MS,
				signal: ctx.signal,
			});
			verdict = parseVerdict(output);
		} catch (error) {
			if (ctx.signal?.aborted) return { block: true, reason: "Plan review was cancelled." };
			ctx.ui.notify(`Plan review did not run (${errorMessage(error)}). The plan goes through unreviewed.`, "warning");
			return;
		} finally {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		}

		const serious = verdict.findings.filter((f) => f.severity !== "minor");
		const minor = verdict.findings.filter((f) => f.severity === "minor");

		if (serious.length > 0) {
			rounds.set(key, round);
			ctx.ui.notify(`Plan review: ${serious.length} issue(s) sent back to the agent for revision.`, "info");
			return { block: true, reason: revisionReason(serious, minor, round, settings.wave) };
		}

		approved.add(hash);
		rounds.delete(key);
		const notes = minor.length > 0 ? `\nMinor notes:\n${formatFindings(minor)}` : "";
		ctx.ui.notify(`Plan review: approved by ${GPT_MODEL}.${notes}`, "info");
		return;
	});
}

function locatePlan(input: Record<string, unknown>, branch: Entry[], ctx: ExtensionContext): LocatedPlan | undefined {
	const inline = typeof input?.plan === "string" ? input.plan.trim() : "";
	if (inline) return { plan: inline, key: `inline:${ctx.sessionManager.getSessionFile() ?? "ephemeral"}` };

	const draftRoot = join(getAgentDir(), "pi-plan-mode");
	for (let i = branch.length - 1; i >= 0; i--) {
		const content = branch[i]?.message?.content;
		if (branch[i]?.message?.role !== "assistant" || !Array.isArray(content)) continue;
		for (const block of (content as Block[]).slice().reverse()) {
			if (block?.type !== "toolCall" || (block.name !== "write" && block.name !== "edit")) continue;
			const path = block.arguments?.path;
			if (typeof path !== "string" || !DRAFT_PATH_PATTERN.test(path) || !path.startsWith(draftRoot)) continue;
			try {
				const plan = readFileSync(path, "utf8").trim();
				return plan ? { plan, key: path, draftPath: path } : undefined;
			} catch {
				return undefined;
			}
		}
	}
	return undefined;
}

function buildPrompt(plan: string, intent: string): string {
	return `You are an independent senior reviewer of an implementation plan written by another AI agent.
The repository is your current working directory. You have read-only tools; use them to verify the plan's claims against the actual code.

Review for: factual errors about the code (files, APIs, behaviour that do not exist or work differently), gaps and missing steps, unhandled edge cases and failure modes, risky or irreversible steps without recovery, missing or weak verification, scope drift from what the user asked, and needless complexity.
If the plan ends with a "Final verification wave" (gates F1–F4, written by other agents), also check that its items are concrete, checkable, true to the plan and the user's requests, and runnable in this repository; report problems in it as findings like any other.
Severity: "blocker" = the plan would fail or cause damage; "major" = significant gap or wrong assumption that should be fixed before approval; "minor" = nice to have. Do not report style preferences. Do not invent problems: approve a sound plan.

What the user asked during planning (their messages, oldest first):
${intent}

The plan:
<plan>
${plan}
</plan>

End your answer with exactly one fenced JSON block and nothing after it:
\`\`\`json
{"verdict":"approve"|"revise","findings":[{"severity":"blocker"|"major"|"minor","title":"...","detail":"...","suggestion":"..."}]}
\`\`\``;
}

function parseVerdict(output: string): Verdict {
	const parsed = parseJsonBlock(output) as Partial<Verdict>;
	if (parsed.verdict !== "approve" && parsed.verdict !== "revise") throw new Error("reviewer verdict is invalid");
	const findings = (Array.isArray(parsed.findings) ? parsed.findings : [])
		.filter((f): f is Finding => !!f && typeof f.title === "string")
		.map((f) => ({ ...f, severity: (["blocker", "major", "minor"] as const).includes(f.severity) ? f.severity : "major" }));
	// A "revise" verdict without serious findings still counts as a request to revise.
	if (parsed.verdict === "revise" && !findings.some((f) => f.severity !== "minor"))
		findings.push({ severity: "major", title: "Reviewer asked for revision without specific findings" });
	return { verdict: parsed.verdict, findings };
}

function formatFindings(findings: Finding[]): string {
	return findings
		.map((f) => {
			const parts = [`- [${f.severity}] ${f.title}`];
			if (f.detail) parts.push(`  ${f.detail}`);
			if (f.suggestion) parts.push(`  Suggestion: ${f.suggestion}`);
			return parts.join("\n");
		})
		.join("\n");
}

function revisionReason(serious: Finding[], minor: Finding[], round: number, wave: boolean): string {
	const minorPart = minor.length > 0 ? `\n\nMinor notes (optional):\n${formatFindings(minor)}` : "";
	const roundLabel = round <= MAX_GPT_ROUNDS ? ` of ${MAX_GPT_ROUNDS}` : ", an extra round the user approved";
	const wavePart = wave
		? `\n\nThe plan now ends with an automatically generated "Final verification wave" section (F1–F4, between verification-wave markers). Keep that section and its markers; edit it only to address findings about it. If you change the rest of the plan, the wave is updated to match automatically.`
		: "";
	return `Automatic plan review by ${GPT_MODEL} (round ${round}${roundLabel}) asks for revisions before the user sees this plan.

Findings:
${formatFindings(serious)}${minorPart}${wavePart}

Revise the plan: fix each finding, or keep your approach and state why in the plan (for example under Assumptions). Verify disputed facts in the code first. Before resubmitting, briefly tell the user which findings you fixed and which you rejected, with why. Then call ${COMPLETE_TOOL} again, alone, with the complete revised plan.`;
}
