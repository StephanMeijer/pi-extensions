/**
 * The final verification wave (F1–F4), after oh-my-openagent's approval gates.
 *
 * Before a plan is reviewed, four GPT agents each define one gate for that plan,
 * in parallel. The gates are appended to the plan as a marked section, so the plan
 * reviewer, the user, the implementer and the completion review all see the same
 * acceptance criteria.
 */
import { createHash } from "node:crypto";
import { errorMessage, GPT_MODEL, runGpt, textBetween } from "./gpt.ts";
import { clip, PLAN_MAX_CHARS } from "./session.ts";

export type GateId = "F1" | "F2" | "F3" | "F4";

export interface Gate {
	id: GateId;
	title: string;
	/** What the defining agent writes for this plan. */
	define: string;
	/** What the completion reviewer checks when the plan has no definition for this gate. */
	fallback: string;
}

export const GATES: readonly Gate[] = [
	{
		id: "F1",
		title: "Plan compliance audit",
		define:
			"Turn every deliverable in the plan into a checklist item an auditor can verify after implementation: each change, file, behaviour, test, documentation update, and every explicit 'must not'. For each, name the file, symbol, command or output that proves it was done as planned.",
		fallback:
			"Every step, change and deliverable in the plan was implemented as planned, and every 'must not' was respected. Deviations need a solid argument.",
	},
	{
		id: "F2",
		title: "Code quality review",
		define:
			"Define the quality bar for this specific change: the repository's own lint, format, typecheck, build and test commands that must pass (find them in package.json, Makefile, pyproject, Cargo.toml, CI config and the like), the conventions of neighbouring code the change must follow, and the specific risks in this change to inspect (error handling, edge cases, security, resource cleanup, dead code, needless complexity). No generic boilerplate.",
		fallback:
			"The changed code is correct, follows the repository's conventions, handles errors and edge cases, adds no dead code or needless complexity, and the repository's own lint, typecheck and test commands pass.",
	},
	{
		id: "F3",
		title: "Real manual QA",
		define:
			"Define hands-on QA scenarios the implementing agent must actually run after implementation and show the output of: exact commands or steps, inputs, and the expected observable result. Cover the main happy path, at least one failure or edge path, and a regression check of existing behaviour. Prefer non-interactive commands; say how to clean up anything a scenario creates.",
		fallback:
			"The implementer actually exercised the result: it ran the main happy path, at least one failure or edge path and a regression check, and the transcript shows output that matches the expected behaviour.",
	},
	{
		id: "F4",
		title: "Scope and ideal-state fidelity",
		define:
			"Work from the user's own requests, not the plan's wording. Name who is affected by this work and list the outcomes they should get (the ideal state), each with how to confirm it. Then fence the scope: files, behaviours and interfaces outside the plan that must stay untouched, and the kinds of scope creep to reject.",
		fallback:
			"The delivered behaviour gives the user what they asked for, item by item, and nothing outside the requested scope changed.",
	},
];

const BEGIN_PREFIX = "<!-- verification-wave:begin body-sha256=";
const BEGIN_PATTERN = /<!-- verification-wave:begin body-sha256=([0-9a-f]{64}) -->/u;
const END_MARKER = "<!-- verification-wave:end -->";
const OUTPUT_START = "<<<GATE";
const OUTPUT_END = "GATE>>>";
const MAX_GATE_CHARS = 4000;
const DEFINE_TIMEOUT_MS = 5 * 60 * 1000;

export interface PlanParts {
	/** The plan without the verification wave section. */
	body: string;
	/** The verification wave section, markers included. */
	section?: string;
	/** Hash of the body the section was generated for. */
	sectionBodyHash?: string;
}

export function splitPlan(plan: string): PlanParts {
	const begin = BEGIN_PATTERN.exec(plan);
	const end = begin ? plan.indexOf(END_MARKER, begin.index) : -1;
	if (!begin || end < 0) return { body: plan.trim() };
	const stop = end + END_MARKER.length;
	return {
		body: `${plan.slice(0, begin.index).trimEnd()}\n\n${plan.slice(stop).trimStart()}`.trim(),
		section: plan.slice(begin.index, stop),
		sectionBodyHash: begin[1],
	};
}

export function hashText(text: string): string {
	return createHash("sha256").update(text.trim()).digest("hex");
}

/** The definition of one gate from a plan's verification wave section, if present. */
export function gateDefinition(plan: string, id: GateId): string | undefined {
	const { section } = splitPlan(plan);
	return section ? extractGate(section, id) : undefined;
}

/** The text under a "### F<n>." heading, up to the next gate heading or the end marker. */
function extractGate(text: string, id: GateId): string | undefined {
	const heading = new RegExp(`^#{2,4}\\s*${id}\\.[^\\n]*$`, "mu").exec(text);
	if (!heading) return undefined;
	const rest = text.slice(heading.index + heading[0].length);
	const next = rest.search(/^#{2,4}\s*F\d+\.|<!-- verification-wave:end -->/mu);
	const gate = (next < 0 ? rest : rest.slice(0, next)).trim();
	return gate || undefined;
}

export type WaveResult =
	| { kind: "unchanged" }
	| { kind: "updated"; plan: string; failed: GateId[] }
	| { kind: "failed"; reason: string };

type GateTexts = Partial<Record<GateId, string>>;

/**
 * Makes sure the plan ends with a verification wave defined for its current body.
 * - No wave yet: four GPT agents define one gate each, in parallel.
 * - Wave exists but the plan changed since: one GPT run updates all four gates.
 * - Wave exists and the plan did not change: kept as is, so edits made to the
 *   wave itself (for example after review) survive.
 */
export async function ensureVerificationWave(
	plan: string,
	intent: string,
	cwd: string,
	signal: AbortSignal | undefined,
	onProgress: (message: string) => void,
): Promise<WaveResult> {
	const parts = splitPlan(plan);
	const bodyHash = hashText(parts.body);
	if (parts.section && parts.sectionBodyHash === bodyHash) return { kind: "unchanged" };

	let gates: GateTexts;
	const notes: Partial<Record<GateId, string>> = {};
	if (parts.section) {
		const previous: GateTexts = Object.fromEntries(GATES.map((g) => [g.id, extractGate(parts.section ?? "", g.id)]));
		onProgress(`${GPT_MODEL}: updating the verification wave (F1–F4) for the revised plan…`);
		let output: string;
		try {
			output = await runGpt({ prompt: updatePrompt(parts.body, intent, previous), cwd, timeoutMs: DEFINE_TIMEOUT_MS, signal });
		} catch (error) {
			if (signal?.aborted) throw error;
			return { kind: "failed", reason: `update failed: ${errorMessage(error)}` };
		}
		const text = textBetween(output, OUTPUT_START, OUTPUT_END);
		if (!text) return { kind: "failed", reason: "the update returned no gates" };
		// A gate the update left out keeps its previous definition.
		gates = Object.fromEntries(GATES.map((g) => [g.id, extractGate(text, g.id) ?? previous[g.id]]));
	} else {
		onProgress(`${GPT_MODEL}: 4 agents are defining the verification wave (F1–F4)…`);
		const results = await Promise.allSettled(
			GATES.map((gate) =>
				runGpt({ prompt: definePrompt(gate, parts.body, intent), cwd, timeoutMs: DEFINE_TIMEOUT_MS, signal }),
			),
		);
		if (signal?.aborted) throw new Error("aborted");
		gates = {};
		GATES.forEach((gate, i) => {
			const result = results[i];
			const text = result.status === "fulfilled" ? textBetween(result.value, OUTPUT_START, OUTPUT_END) : undefined;
			if (text) gates[gate.id] = stripGateHeading(text, gate.id);
			else notes[gate.id] = result.status === "rejected" ? errorMessage(result.reason) : "no gate text in the answer";
		});
		if (GATES.every((g) => !gates[g.id])) return { kind: "failed", reason: Object.values(notes)[0] ?? "no gate text" };
	}

	const failed = GATES.filter((g) => !gates[g.id] || isPlaceholder(gates[g.id] ?? "")).map((g) => g.id);
	const blocks = GATES.map((gate) => {
		const text = gates[gate.id];
		if (text && !isPlaceholder(text)) return `### ${gate.id}. ${gate.title}\n\n${clip(text, MAX_GATE_CHARS)}`;
		return `### ${gate.id}. ${gate.title}\n\n${placeholder(gate, notes[gate.id] ?? "no definition")}`;
	});
	const section = [
		`${BEGIN_PREFIX}${bodyHash} -->`,
		"## Final verification wave",
		"",
		`After implementation, four independent ${GPT_MODEL} reviewers check the work against these gates in parallel, and every gate must pass. Satisfy each item, run the F3 scenarios for real and show their output, or argue with evidence why an item does not apply. (Defined automatically from the plan above; keep this section when revising the plan.)`,
		"",
		blocks.join("\n\n"),
		END_MARKER,
	].join("\n");
	const updated = `${parts.body}\n\n${section}\n`;
	if (updated.length > PLAN_MAX_CHARS)
		return { kind: "failed", reason: `the plan would exceed pi-plan-mode's ${PLAN_MAX_CHARS} character limit` };
	return { kind: "updated", plan: updated, failed };
}

const PLACEHOLDER_PREFIX = "_Not defined automatically";

function placeholder(gate: Gate, why: string): string {
	return `${PLACEHOLDER_PREFIX} (${why}). The completion review uses its general definition: ${gate.fallback}_`;
}

function isPlaceholder(text: string): boolean {
	return text.startsWith(PLACEHOLDER_PREFIX);
}

function stripGateHeading(text: string, id: GateId): string {
	return text.replace(new RegExp(`^#{1,4}\\s*${id}\\.[^\\n]*\\n+`, "u"), "").trim();
}

const GATE_RULES = `- Specific to this plan and this repository. No generic advice.
- Every item must follow from the plan or the user's request. Do not add requirements they do not imply; if an item needs example values, use ones the plan already names.
- 4 to 12 items per gate, each a checkbox line "- [ ] F<gate>.<n> <what must be true>" followed by an indented "Verify: <how a reviewer confirms it>" line.
- Under 3000 characters per gate.`;

function definePrompt(gate: Gate, body: string, intent: string): string {
	return `You define one acceptance gate for an implementation plan written by an AI agent. After the plan is implemented, an independent reviewer will check the work against your gate, and the implementer must satisfy every item or argue with evidence why it does not apply.

The repository is your current working directory. You have read-only tools; use them to ground the gate in real files, symbols and commands. Do not invent commands or paths you have not checked.

Your gate: ${gate.id}. ${gate.title}
${gate.define}

Other agents define the other gates in parallel (F1 plan compliance, F2 code quality, F3 real manual QA, F4 scope and ideal-state fidelity). Stay within yours.

Rules:
${GATE_RULES}
- No heading, no preamble.

What the user asked (their messages, oldest first):
${intent}

The plan:
<plan>
${body}
</plan>

Reply with your gate between a line containing only ${OUTPUT_START} and a line containing only ${OUTPUT_END}, and nothing after it.`;
}

function updatePrompt(body: string, intent: string, previous: GateTexts): string {
	const gateList = GATES.map((g) => `- ${g.id}. ${g.title}: ${g.define}`).join("\n");
	const current = GATES.map((g) => `### ${g.id}. ${g.title}\n\n${previous[g.id] ?? "(missing)"}`).join("\n\n");
	return `An implementation plan written by an AI agent was revised. Update its four acceptance gates (the final verification wave) so they match the revised plan. After the plan is implemented, independent reviewers check the work against these gates, and the implementer must satisfy every item or argue with evidence why it does not apply.

The repository is your current working directory. You have read-only tools; use them to ground new or changed items in real files, symbols and commands. Do not invent commands or paths you have not checked.

The gates:
${gateList}

How to update:
- Edit the current gates; do not rewrite them from scratch. Keep every item that still applies, word for word, including edits made after earlier reviews.
- Change items the revision affects, remove items for things the plan dropped, and add items for what it added.
- A gate that is missing or says it was not defined: define it.

Rules:
${GATE_RULES}

What the user asked (their messages, oldest first):
${intent}

The revised plan:
<plan>
${body}
</plan>

The current gates:
<gates>
${current}
</gates>

Reply with all four gates, each under its heading exactly as in the current gates ("### F1. ${GATES[0].title}" and so on), between a line containing only ${OUTPUT_START} and a line containing only ${OUTPUT_END}, and nothing after it.`;
}
