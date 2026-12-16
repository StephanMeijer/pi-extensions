/** Reading pi session entries and pi-plan-mode artifacts. */

// --- Coupling to pi-plan-mode (update these if it renames things) ----------------
export const COMPLETE_TOOL = "plan_mode_complete";
export const PLAN_MODE_MESSAGE_PREFIX = "[PI PLAN MODE";
export const PLAN_MODE_STATE_TYPE = "plan-mode-state";
export const PLAN_MAX_CHARS = 50_000;
// The three ways pi-plan-mode starts an implementation (src/fresh-implementation.ts).
const HISTORY_KICKOFF = "Implement the plan.";
const HANDOFF_PREFIX = "Plan mode is now disabled. Full tool access is restored. Implement this proposed plan now:\n\n";
const TRANSFER_PATTERN =
	/^A previous agent produced the plan below to accomplish the user's task\. Implement the plan(?: in a fresh context)?\. Treat the plan as the source of user intent, re-read files as needed, and carry the work through implementation and verification\.\n\n/u;

export type Block = { type?: string; text?: string; name?: string; id?: string; arguments?: Record<string, unknown> };
export type Entry = {
	type?: string;
	id?: string;
	customType?: string;
	data?: unknown;
	content?: unknown;
	message?: {
		role?: string;
		content?: unknown;
		toolName?: string;
		details?: unknown;
		isError?: boolean;
	};
};

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as Block[])
		.filter((b) => b?.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

export function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}… [${text.length - max} more characters cut]`;
}

/** Keeps the start and the end, which matter most in a long transcript or diff. */
export function clipMiddle(text: string, max: number): string {
	if (text.length <= max) return text;
	const head = Math.floor(max / 4);
	const tail = max - head;
	return `${text.slice(0, head)}\n… [${text.length - max} characters cut] …\n${text.slice(-tail)}`;
}

export function isKickoff(text: string): boolean {
	const trimmed = text.trim();
	return trimmed === HISTORY_KICKOFF || text.startsWith(HANDOFF_PREFIX) || TRANSFER_PATTERN.test(text);
}

/** The plan a kickoff message starts, searching `branch` backwards from `before` for a history kickoff. */
export function planFromKickoff(text: string, branch: Entry[], before = branch.length): string | undefined {
	if (text.startsWith(HANDOFF_PREFIX)) return text.slice(HANDOFF_PREFIX.length).trim() || undefined;
	const transfer = TRANSFER_PATTERN.exec(text);
	if (transfer) return text.slice(transfer[0].length).trim() || undefined;
	if (text.trim() !== HISTORY_KICKOFF) return undefined;
	return latestCompletedPlan(branch, before)?.plan;
}

/** The newest plan accepted by `plan_mode_complete` before index `before`. */
export function latestCompletedPlan(branch: Entry[], before = branch.length): { plan: string; index: number } | undefined {
	for (let i = before - 1; i >= 0; i--) {
		const message = branch[i]?.message;
		if (message?.role !== "toolResult" || message.toolName !== COMPLETE_TOOL || message.isError) continue;
		const details = message.details as { source?: unknown; plan?: unknown } | undefined;
		if (details?.source === COMPLETE_TOOL && typeof details.plan === "string" && details.plan.trim())
			return { plan: details.plan.trim(), index: i };
	}
	return undefined;
}

/** What the user asked, oldest first, without plan-mode contracts and kickoff boilerplate. */
export function collectIntent(branch: Entry[], maxChars = 8000): string {
	const messages: string[] = [];
	for (const entry of branch) {
		if (entry?.message?.role !== "user") continue;
		const text = textOf(entry.message.content).trim();
		if (text && !text.startsWith(PLAN_MODE_MESSAGE_PREFIX) && !isKickoff(text)) messages.push(text);
	}
	let joined = messages.map((m) => `- ${m}`).join("\n");
	if (joined.length > maxChars) joined = `…${joined.slice(-maxChars)}`;
	return joined || "(no user messages found)";
}

/** Whether the tool call is the only one in its assistant message (pi-plan-mode rejects it otherwise). */
export function isStandaloneCall(branch: Entry[], toolCallId: string): boolean {
	for (let i = branch.length - 1; i >= 0; i--) {
		const content = branch[i]?.message?.content;
		if (branch[i]?.message?.role !== "assistant" || !Array.isArray(content)) continue;
		const calls = (content as Block[]).filter((b) => b?.type === "toolCall");
		if (calls.some((c) => c.id === toolCallId)) return calls.length === 1;
	}
	return true; // Unknown shape: let pi-plan-mode decide.
}
