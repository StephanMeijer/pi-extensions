/**
 * Completion review: after the agent implements an approved plan, four GPT
 * reviewers check the work in parallel, one per gate of the final verification wave
 * (F1–F4). Gaps go back to the agent, which fixes them or argues with evidence why
 * not; only solid arguments are accepted. Gates that rejected are reviewed again
 * after the agent's next run, until every gate approves. After MAX_GPT_ROUNDS
 * rounds, each further round needs the user's consent.
 *
 * Fails open: a reviewer that cannot run is reported to the user and retried later;
 * it never blocks the agent.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errorMessage, GPT_MODEL, MAX_GPT_ROUNDS, parseJsonBlock, runGpt } from "./gpt.ts";
import {
	type Block,
	clip,
	clipMiddle,
	collectIntent,
	type Entry,
	isKickoff,
	latestCompletedPlan,
	PLAN_MODE_STATE_TYPE,
	planFromKickoff,
	textOf,
} from "./session.ts";
import { GATES, type Gate, type GateId, gateDefinition, hashText } from "./verification-wave.ts";

const STATE_TYPE = "plan-verification";
const REPORT_TYPE = "plan-verification-report";
const STATUS_KEY = "plan-verify";
const REVIEW_TIMEOUT_MS = 10 * 60 * 1000;
const GIT_TIMEOUT_MS = 15_000;
const MAX_DIFF_CHARS = 80_000;
const MAX_TRANSCRIPT_CHARS = 60_000;
const MAX_TEXT_CHARS = 3000;
const MAX_TOOL_ARGS_CHARS = 600;
const MAX_TOOL_RESULT_CHARS = 1500;
const MAX_REPORT_IN_TRANSCRIPT_CHARS = 6000;

type GateVerdict = "approve" | "reject" | "error";
type RoundStatus = "gaps" | "incomplete" | "passed" | "stopped";

interface Baseline {
	kind: "baseline";
	planHash: string;
	baseSha?: string;
	dirty: string[];
}
interface RoundState {
	kind: "round";
	planHash: string;
	round: number;
	status: RoundStatus;
	verdicts: Partial<Record<GateId, GateVerdict>>;
}
interface Gap {
	item?: string;
	title: string;
	detail?: string;
	evidence?: string;
	fix?: string;
}
interface Justification {
	item?: string;
	reason: string;
}
interface GateReview {
	verdict: "approve" | "reject";
	pausedForUser: boolean;
	gaps: Gap[];
	accepted: Justification[];
	notes: string[];
}

type Outcome =
	| { kind: "skip"; reason: string }
	| { kind: "paused" }
	| { kind: "error"; message: string }
	| { kind: "report"; state: RoundState; content: string };

export interface CompletionReviewSettings {
	verify: boolean;
}

export function registerCompletionReview(pi: ExtensionAPI, settings: CompletionReviewSettings) {
	pi.registerCommand("verify", {
		description: "Final verification wave (F1–F4) after plan implementation: now, on, off, or status",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "on" || arg === "off") settings.verify = arg === "on";
			if (arg === "on" || arg === "off" || arg === "status") {
				ctx.ui.notify(
					`Automatic final verification after plan implementation is ${settings.verify ? "on" : "off"} (4 parallel ${GPT_MODEL} reviewers, ${MAX_GPT_ROUNDS} automatic rounds, then asks). Run /verify to check now.`,
					"info",
				);
				return;
			}
			if (arg && arg !== "now") {
				ctx.ui.notify("Usage: /verify [now|on|off|status]", "warning");
				return;
			}
			const outcome = await verify(ctx, true);
			if (outcome.kind === "skip") ctx.ui.notify(`Final verification: ${outcome.reason}`, "warning");
			else if (outcome.kind === "paused")
				ctx.ui.notify("Final verification: the agent is waiting for your input; run /verify again later.", "info");
			else if (outcome.kind === "error") ctx.ui.notify(`Final verification did not run (${outcome.message}).`, "warning");
			else {
				pi.appendEntry(STATE_TYPE, outcome.state);
				const sendToAgent = outcome.state.status === "gaps";
				pi.sendMessage(
					{ customType: REPORT_TYPE, content: outcome.content, display: true },
					ctx.isIdle() ? { triggerTurn: sendToAgent } : { deliverAs: "followUp", triggerTurn: sendToAgent },
				);
			}
		},
	});

	// Record where the implementation starts, so the review sees exactly its changes.
	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user" || !isKickoff(event.prompt)) return;
		const plan = planFromKickoff(event.prompt, ctx.sessionManager.getBranch() as Entry[]);
		if (!plan) return;
		const baseSha = (await git(pi, ctx, ["rev-parse", "HEAD"]))?.trim() || undefined;
		const status = await git(pi, ctx, ["status", "--porcelain"]);
		const dirty = (status ?? "")
			.split("\n")
			.map((line) => line.slice(3).trim())
			.filter(Boolean);
		pi.appendEntry<Baseline>(STATE_TYPE, { kind: "baseline", planHash: hashText(plan), baseSha, dirty });
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (!settings.verify || event.outcome !== "completed" || event.continue) return;
		const outcome = await verify(ctx, false);
		if (outcome.kind === "skip") return;
		if (outcome.kind === "paused") {
			ctx.ui.notify("Final verification postponed: the agent is waiting for your input.", "info");
			return;
		}
		if (outcome.kind === "error") {
			ctx.ui.notify(`Final verification did not run (${outcome.message}). Run /verify to retry.`, "warning");
			return;
		}
		return {
			entries: [
				...event.entries,
				{ type: "custom", customType: STATE_TYPE, data: outcome.state },
				{ type: "custom_message", customType: REPORT_TYPE, content: outcome.content, display: true },
			],
			continue: outcome.state.status === "gaps",
		};
	});

	async function verify(ctx: ExtensionContext, manual: boolean): Promise<Outcome> {
		const branch = ctx.sessionManager.getBranch() as Entry[];
		const start = findImplementation(branch, manual);
		if (!start) return { kind: "skip", reason: "no implemented plan found in this session branch" };
		if (start.planningAgain) return { kind: "skip", reason: "plan mode is active again" };

		const planHash = hashText(start.plan);
		const last = latestState<RoundState>(branch, "round", planHash);
		const baseline = latestState<Baseline>(branch, "baseline", planHash);
		const continuing = last !== undefined && (last.status === "gaps" || last.status === "incomplete");
		if (!manual && !continuing && last) return { kind: "skip", reason: `already ${last.status}` };

		const round = continuing ? last.round + 1 : 1;
		if (round > MAX_GPT_ROUNDS && !manual && last) {
			const reviewAgain = "Review again";
			const choice = ctx.hasUI
				? await ctx.ui.select(
						`The final verification wave has run ${round - 1} rounds and still finds gaps. Run round ${round}?`,
						[reviewAgain, "Stop verifying this plan"],
					)
				: undefined;
			if (choice !== reviewAgain) {
				const state: RoundState = { ...last, round: round - 1, status: "stopped" };
				return {
					kind: "report",
					state,
					content: `[Final verification wave stopped by the user after ${round - 1} rounds] Open gates: ${openGates(state.verdicts).join(", ") || "none"}. Run /verify to check again.`,
				};
			}
		}

		const previous = continuing ? last.verdicts : {};
		const gates = GATES.filter((gate) => previous[gate.id] !== "approve");
		const packet = await buildPacket(pi, ctx, branch, start, baseline);

		ctx.ui.notify(`${GPT_MODEL}: final verification round ${round}, gates ${gates.map((g) => g.id).join(", ")}…`, "info");
		ctx.ui.setStatus(STATUS_KEY, "final verification running…");
		let results: PromiseSettledResult<GateReview>[];
		try {
			results = await Promise.allSettled(
				gates.map(async (gate) =>
					parseGateReview(
						await runGpt({
							prompt: reviewPrompt(gate, gateDefinition(start.plan, gate.id), packet),
							cwd: ctx.cwd,
							timeoutMs: REVIEW_TIMEOUT_MS,
							signal: ctx.signal,
						}),
					),
				),
			);
		} finally {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		}
		if (ctx.signal?.aborted) return { kind: "error", message: "cancelled" };

		const reviews = new Map<GateId, GateReview>();
		const errors = new Map<GateId, string>();
		gates.forEach((gate, i) => {
			const result = results[i];
			if (result.status === "fulfilled") reviews.set(gate.id, result.value);
			else errors.set(gate.id, errorMessage(result.reason));
		});
		if (reviews.size === 0) return { kind: "error", message: [...errors.values()][0] ?? "no reviewer ran" };
		if ([...reviews.values()].some((r) => r.pausedForUser)) return { kind: "paused" };

		const verdicts: Partial<Record<GateId, GateVerdict>> = { ...previous };
		for (const gate of gates) verdicts[gate.id] = reviews.get(gate.id)?.verdict ?? "error";
		const rejected = gates.some((g) => verdicts[g.id] === "reject");
		const status: RoundStatus = rejected ? "gaps" : openGates(verdicts).length > 0 ? "incomplete" : "passed";
		const state: RoundState = { kind: "round", planHash, round, status, verdicts };
		return { kind: "report", state, content: formatReport(state, reviews, errors) };
	}
}

interface ImplementationStart {
	plan: string;
	/** Index of the kickoff message, or of the completed plan for a manual check. */
	index: number;
	/** Plan mode was entered again after the implementation started. */
	planningAgain: boolean;
}

function findImplementation(branch: Entry[], manual: boolean): ImplementationStart | undefined {
	let planningAgain = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type === "custom" && entry.customType === PLAN_MODE_STATE_TYPE) {
			if ((entry.data as { enabled?: unknown } | undefined)?.enabled === true) planningAgain = true;
			continue;
		}
		if (entry?.message?.role !== "user") continue;
		const text = textOf(entry.message.content);
		if (!isKickoff(text)) continue;
		const plan = planFromKickoff(text, branch, i);
		if (plan) return { plan, index: i, planningAgain };
	}
	// A manual check also works when the user started implementing without the plan-mode menu.
	const completed = manual ? latestCompletedPlan(branch) : undefined;
	return completed ? { ...completed, planningAgain: false } : undefined;
}

function latestState<T extends Baseline | RoundState>(branch: Entry[], kind: T["kind"], planHash: string): T | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type !== "custom" || entry.customType !== STATE_TYPE) continue;
		const data = entry.data as Partial<T> | undefined;
		if (data?.kind === kind && data.planHash === planHash) return data as T;
	}
	return undefined;
}

function openGates(verdicts: Partial<Record<GateId, GateVerdict>>): GateId[] {
	return GATES.filter((g) => verdicts[g.id] !== "approve").map((g) => g.id);
}

async function git(pi: ExtensionAPI, ctx: ExtensionContext, args: string[]): Promise<string | undefined> {
	try {
		const result = await pi.exec("git", args, { cwd: ctx.cwd, timeout: GIT_TIMEOUT_MS, signal: ctx.signal });
		return result.code === 0 ? result.stdout : undefined;
	} catch {
		return undefined;
	}
}

async function buildPacket(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	branch: Entry[],
	start: ImplementationStart,
	baseline: Baseline | undefined,
): Promise<string> {
	const base = baseline?.baseSha ?? "HEAD";
	const [status, stat, diff, untracked] = await Promise.all([
		git(pi, ctx, ["status", "--porcelain"]),
		git(pi, ctx, ["diff", "--stat", base]),
		git(pi, ctx, ["diff", base]),
		git(pi, ctx, ["ls-files", "--others", "--exclude-standard"]),
	]);
	const changes =
		status === undefined
			? "The working directory is not a git repository (or git failed). Inspect the files the transcript touched with your tools."
			: [
					baseline?.baseSha
						? `Baseline commit, recorded when the implementation started: ${baseline.baseSha}`
						: "No baseline was recorded; the diff below is against HEAD and misses work the agent may have committed.",
					baseline && baseline.dirty.length > 0
						? `Files that already had uncommitted changes before the implementation started (their earlier changes are not the agent's): ${baseline.dirty.join(", ")}`
						: "",
					`### git status --porcelain\n${status.trim() || "(clean)"}`,
					`### git diff --stat ${base}\n${stat?.trim() || "(no changes to tracked files)"}`,
					`### git diff ${base}\n${clipMiddle(diff?.trim() || "(empty)", MAX_DIFF_CHARS)}`,
					`### Untracked files (not in the diff; read them with your tools)\n${untracked?.trim() || "(none)"}`,
				]
					.filter(Boolean)
					.join("\n\n");

	return `## What the user asked (their messages, oldest first)
${collectIntent(branch)}

## The approved plan
<plan>
${start.plan}
</plan>

## Repository changes since the implementation started
${changes}

## Implementation transcript (the agent's messages, tool calls and tool output since the implementation started; earlier verification reports included)
${transcript(branch.slice(start.index + 1))}`;
}

function transcript(entries: Entry[]): string {
	const lines: string[] = [];
	for (const entry of entries) {
		if (entry?.type === "custom_message" && entry.customType === REPORT_TYPE) {
			lines.push(`[Verification report]\n${clip(textOf(entry.content), MAX_REPORT_IN_TRANSCRIPT_CHARS)}`);
			continue;
		}
		const message = entry?.message;
		if (!message) continue;
		if (message.role === "user") lines.push(`[User] ${clip(textOf(message.content), MAX_TEXT_CHARS)}`);
		else if (message.role === "toolResult")
			lines.push(
				`[Result of ${message.toolName ?? "tool"}${message.isError ? ", error" : ""}] ${clip(textOf(message.content), MAX_TOOL_RESULT_CHARS)}`,
			);
		else if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content as Block[]) {
				if (block?.type === "text" && block.text?.trim()) lines.push(`[Agent] ${clip(block.text.trim(), MAX_TEXT_CHARS)}`);
				else if (block?.type === "toolCall")
					lines.push(`[Agent calls ${block.name}] ${clip(JSON.stringify(block.arguments ?? {}), MAX_TOOL_ARGS_CHARS)}`);
			}
		}
	}
	return clipMiddle(lines.join("\n"), MAX_TRANSCRIPT_CHARS) || "(empty)";
}

function reviewPrompt(gate: Gate, definition: string | undefined, packet: string): string {
	const qaPart =
		gate.id === "F3"
			? "\n- You cannot run anything yourself. For each QA scenario, check that the transcript shows the implementer actually ran it and that the output matches the expected result. A scenario that was not run, or ran without visible output, is a gap: say exactly what to run."
			: "";
	return `You are reviewer ${gate.id} (${gate.title}) in the final verification wave for work another AI agent, the implementer, just did to carry out an approved plan. Four reviewers check the same work in parallel, one gate each; you own only ${gate.id}.
The repository is your current working directory. You have read-only tools (read, grep, find, ls).

Your gate:
${definition ?? `(The plan has no definition for this gate; use this general one.) ${gate.fallback}`}

Rules:
- The implementer's reports are claims, not evidence. Verify them against the repository, the diff and the tool output in the transcript.
- Judge only your gate. Report only real gaps against it: no style preferences, no new scope.
- Judge substance, not ceremony. When the evidence shows an item's intent is met (for example, test output shows the tests pass), do not reject it over form, such as a missing exit-status line or a check run with a different but equivalent command. Example values in a gate item illustrate it; they are not extra requirements beyond the plan and the user's request.
- A gap the implementer deliberately left open counts as resolved only when the implementer argued it solidly: specific, backed by evidence (code, command output, or the user's own words), and consistent with what the user wants. Good reasons include: the plan item was wrong about the code, it would cause harm, or the user changed the scope. Reject vague reasons such as "not needed", "out of scope", "too complex" or "can be done later" when they come without evidence. List each argument you accept under accepted_justifications; for each one you reject, say why in that gap's detail.${qaPart}
- agent_state is "paused_for_user" only when the implementer's last message asks the user for a decision or input it genuinely needs before it can continue; otherwise "finished".
- Approve only when every item of your gate is met or solidly justified.

The review packet:
<packet>
${packet}
</packet>

End your answer with exactly one fenced JSON block and nothing after it:
\`\`\`json
{"verdict":"approve"|"reject","agent_state":"finished"|"paused_for_user","gaps":[{"item":"${gate.id}.1","title":"...","detail":"...","evidence":"...","fix":"..."}],"accepted_justifications":[{"item":"${gate.id}.2","reason":"..."}],"notes":["..."]}
\`\`\``;
}

function parseGateReview(output: string): GateReview {
	const parsed = parseJsonBlock(output) as Record<string, unknown>;
	if (parsed.verdict !== "approve" && parsed.verdict !== "reject") throw new Error("reviewer verdict is invalid");
	const gaps = (Array.isArray(parsed.gaps) ? parsed.gaps : []).filter(
		(g): g is Gap => !!g && typeof (g as Gap).title === "string",
	);
	const accepted = (Array.isArray(parsed.accepted_justifications) ? parsed.accepted_justifications : []).filter(
		(j): j is Justification => !!j && typeof (j as Justification).reason === "string",
	);
	const notes = (Array.isArray(parsed.notes) ? parsed.notes : []).filter((n): n is string => typeof n === "string");
	// A rejection always names something to fix, and listed gaps always mean rejection.
	if (parsed.verdict === "reject" && gaps.length === 0)
		gaps.push({ title: "Reviewer rejected the gate without naming a specific gap" });
	return {
		verdict: gaps.length > 0 ? "reject" : "approve",
		pausedForUser: parsed.agent_state === "paused_for_user",
		gaps,
		accepted,
		notes,
	};
}

function formatReport(state: RoundState, reviews: Map<GateId, GateReview>, errors: Map<GateId, string>): string {
	const icon: Record<GateVerdict, string> = { approve: "✅", reject: "❌", error: "⚠️" };
	const board = GATES.map((g) => `${g.id} ${icon[state.verdicts[g.id] ?? "error"]}`).join(" · ");
	const roundLabel = state.round <= MAX_GPT_ROUNDS ? `round ${state.round} of ${MAX_GPT_ROUNDS}` : `extra round ${state.round}`;
	const sections: string[] = [];
	for (const gate of GATES) {
		const review = reviews.get(gate.id);
		const error = errors.get(gate.id);
		if (error) sections.push(`## ${gate.id}. ${gate.title}: reviewer did not run\n${error}`);
		if (!review) continue;
		const parts: string[] = [];
		if (review.gaps.length > 0)
			parts.push(
				review.gaps
					.map((g) =>
						[
							`- **${g.item ? `${g.item} ` : ""}${g.title}**`,
							g.detail ? `  ${g.detail}` : "",
							g.evidence ? `  Evidence: ${g.evidence}` : "",
							g.fix ? `  Fix: ${g.fix}` : "",
						]
							.filter(Boolean)
							.join("\n"),
					)
					.join("\n"),
			);
		if (review.accepted.length > 0)
			parts.push(
				`Accepted justifications:\n${review.accepted.map((j) => `- ${j.item ? `${j.item}: ` : ""}${j.reason}`).join("\n")}`,
			);
		if (review.notes.length > 0) parts.push(`Notes:\n${review.notes.map((n) => `- ${n}`).join("\n")}`);
		const verdict = review.verdict === "approve" ? "approved" : "rejected";
		sections.push(`## ${gate.id}. ${gate.title}: ${verdict}${parts.length > 0 ? `\n${parts.join("\n\n")}` : ""}`);
	}
	const body = sections.join("\n\n");

	if (state.status === "passed")
		return `[Final verification wave passed, ${roundLabel}, ${GPT_MODEL}] ${board}\nEvery gate approved the implementation of the plan.${body ? `\n\n${body}` : ""}`;
	if (state.status === "incomplete")
		return `[Final verification wave incomplete, ${roundLabel}, ${GPT_MODEL}] ${board}\nNo gaps were found, but some reviewers did not run. They run again after the agent's next turn, or now with /verify.\n\n${body}`;
	return `[Final verification wave, ${roundLabel}, ${GPT_MODEL}] ${board}
The implementation of the approved plan is not finished: the rejected gates below found gaps.

${body}

What to do now:
1. Fix each gap and verify the fix for real: run the commands and show their output.
2. If you deliberately leave a gap open, argue it in your reply with concrete evidence (code, command output, or the user's own words). The reviewers accept solid arguments and reject vague ones such as "not needed", "out of scope" or "too complex".
3. End with a short report per gap: "Fixed: how you verified it" or "Not fixed: your argument". The rejected gates then review the work again automatically.`;
}
