/**
 * Runs GPT as a separate, read-only `pi -p` process. The prompt goes in through a
 * temporary `@file` attachment, so large review packets never hit the OS limit on
 * command-line argument length.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const GPT_MODEL = "openai/gpt-6.2-sol";
export const GPT_THINKING = "medium";
/** Automatic GPT rounds per gate; each round after this asks the user first. */
export const MAX_GPT_ROUNDS = 5;

const READ_ONLY_TOOLS = "read,grep,find,ls";
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_CHARS = 4000;

export interface GptRequest {
	prompt: string;
	cwd: string;
	timeoutMs: number;
	signal?: AbortSignal;
}

export async function runGpt({ prompt, cwd, timeoutMs, signal }: GptRequest): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), "pi-plan-gates-"));
	const promptFile = join(dir, "prompt.md");
	writeFileSync(promptFile, prompt, { mode: 0o600 });
	try {
		return await spawnPi(
			[
				"-p",
				"--no-session",
				"--no-extensions",
				"--no-mcp",
				"--no-context-files",
				"--no-skills",
				"--no-prompt-templates",
				"--model",
				GPT_MODEL,
				"--thinking",
				GPT_THINKING,
				"--tools",
				READ_ONLY_TOOLS,
				`@${promptFile}`,
				"Follow the instructions in the attached file.",
			],
			cwd,
			timeoutMs,
			signal,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function spawnPi(args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("aborted"));
			return;
		}
		const child = spawn("pi", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (error: Error | undefined, value = "") => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (error) reject(error);
			else resolve(value);
		};
		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			finish(new Error(`timed out after ${timeoutMs / 1000}s`));
		}, timeoutMs);
		const onAbort = () => {
			child.kill("SIGTERM");
			finish(new Error("aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		child.stdout.on("data", (d: Buffer) => {
			if (stdout.length < MAX_OUTPUT_BYTES) stdout += d.toString();
		});
		child.stderr.on("data", (d: Buffer) => {
			if (stderr.length < MAX_STDERR_CHARS) stderr += d.toString();
		});
		child.on("error", (error) => finish(error));
		child.on("close", (code) => {
			if (code === 0) finish(undefined, stdout);
			else finish(new Error(`GPT exited with code ${code}: ${stderr.trim().slice(-300)}`));
		});
	});
}

export function parseJsonBlock(output: string): unknown {
	const raw = [...output.matchAll(/```json\s*([\s\S]*?)```/gu)].at(-1)?.[1];
	if (!raw) throw new Error("GPT returned no JSON block");
	return JSON.parse(raw);
}

/** Text between the last `start` line and the `end` line after it. Unlike a fenced block, it may contain fences. */
export function textBetween(output: string, start: string, end: string): string | undefined {
	const from = output.lastIndexOf(start);
	if (from < 0) return undefined;
	const to = output.indexOf(end, from + start.length);
	if (to < 0) return undefined;
	return output.slice(from + start.length, to).trim();
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
