import * as fs from "node:fs/promises";
import * as path from "node:path";
import { acquireFileLock, isEnoent, isRecord, readLines, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import type { AgyAccount } from "./accounts";
import chatAgent from "./chat-agent.md" with { type: "text" };
import { accountsRoot, agyEnv, agyPath } from "./cli";
import imageAgent from "./image-agent.md" with { type: "text" };
import { numberField } from "./parse";
import { childProcessOptions, killChildProcess } from "./process";

export interface NativeResult {
	sessionId: string;
	stopReason: "end_turn" | "length";
	contextTokens?: number;
	usage?: {
		inputTokens: number;
		outputTokens: number;
		cachedReadTokens: number;
		cachedWriteTokens: number;
		totalTokens: number;
		thoughtTokens: number;
	};
}

interface PrintRun {
	account: AgyAccount;
	cwd: string;
	model: string;
	effort?: string;
	signal?: AbortSignal;
	prompt: string;
	attachmentDir?: string;
	previous?: string;
	onText(delta: string): void;
	onSession?(id: string): void;
	onPermissionDenied?(): void;
	onImageTool?(state: "started" | "completed" | "failed"): void;
}

// ACTIVE is a notification, not an approval request. Only the image profile has a native tool.
const settings = JSON.stringify({
	permissions: { deny: ["run_command(*)", "write_file(*)", "edit_file(*)", "mcp(*)", "unsandboxed(*)"] },
});

async function installAgent(home: string, name: string, definition: string) {
	const file = path.join(home, ".gemini", "config", "agents", `${name}.md`);
	try {
		if ((await Bun.file(file).text()) === definition) return;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${crypto.randomUUID()}`;
	await Bun.write(temporary, definition);
	await fs.rename(temporary, file);
}

export async function runCli(turn: PrintRun): Promise<NativeResult> {
	turn.signal?.throwIfAborted();
	const { home, id } = turn.account;
	const locks = path.join(accountsRoot, "locks");
	await fs.mkdir(locks, { recursive: true, mode: 0o700 });
	// A resumed conversation has one writer. Independent turns share only the startup
	// lease for profile installation and credential refresh, released at agy's init.
	const conversation = turn.previous
		? tryAcquireFileLock(path.join(locks, `${id}-${Bun.hash(turn.previous)}`))
		: undefined;
	if (conversation === null) throw new Error("This Antigravity conversation is already running.");
	try {
		const startup = await acquireFileLock(path.join(locks, id), {
			retries: 300,
			retryDelayMs: 100,
			signal: turn.signal,
		});
		try {
			const agent = turn.onImageTool ? "agy-image" : "print-chat";
			await installAgent(home, agent, turn.onImageTool ? imageAgent : chatAgent);
			const args = [
				agyPath,
				"--model",
				turn.model,
				"--input-format",
				"stream-json",
				"--output-format",
				"stream-json",
				"--disable-slash-commands",
				"--no-server",
				"--agent",
				agent,
				"--sandbox",
				"--settings",
				settings,
			];
			if (turn.effort) args.push("--effort", turn.effort);
			if (turn.previous) args.push("--conversation", turn.previous);
			if (turn.attachmentDir) args.push("--add-dir", turn.attachmentDir);
			turn.signal?.throwIfAborted();
			return await print(turn, args, () => startup.release());
		} finally {
			startup.release();
		}
	} finally {
		conversation?.release();
	}
}

async function print(turn: PrintRun, args: string[], initialized: () => void): Promise<NativeResult> {
	const child = Bun.spawn(args, {
		...childProcessOptions(),
		cwd: turn.cwd,
		env: agyEnv(turn.account.home),
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const abort = () => killChildProcess(child);
	const timeout = setTimeout(abort, 60 * 60_000);
	turn.signal?.addEventListener("abort", abort, { once: true });
	const stderrPromise = Bun.readableStreamToText(child.stderr);
	let streamed = "";
	let sessionId: string | undefined;
	const observeSession = (id: unknown) => {
		if (typeof id !== "string" || !id.trim()) return;
		if ((turn.previous && id !== turn.previous) || (sessionId && id !== sessionId))
			throw new Error("agy returned a different conversation ID during the turn.");
		if (sessionId) return;
		sessionId = id;
		turn.onSession?.(id);
	};
	let contextTokens = 0;
	let thoughtTokens = 0;
	let result: Record<string, unknown> | undefined;
	try {
		child.stdin.write(`${JSON.stringify({ event: "user", message: { content: turn.prompt } })}\n`);
		await child.stdin.end();
		const decoder = new TextDecoder();
		for await (const line of readLines(child.stdout, turn.signal)) {
			turn.signal?.throwIfAborted();
			if (result) continue;
			let event: unknown;
			try {
				event = JSON.parse(decoder.decode(line));
			} catch {
				continue;
			}
			if (!isRecord(event)) continue;
			if (event.event === "init" && typeof event.conversation_id === "string") {
				initialized();
				observeSession(event.conversation_id);
			} else if (event.event === "step_update" && isRecord(event.step_update)) {
				const update = event.step_update;
				observeSession(update.conversation_id);
				turn.signal?.throwIfAborted();
				if (update.step_type === "agent_response") {
					if (typeof update.text_delta === "string" && update.text_delta) {
						streamed += update.text_delta;
						turn.onText(update.text_delta);
					}
					if (update.state === "DONE" && isRecord(update.usage)) {
						const step = update.usage;
						contextTokens =
							numberField(step.input_tokens) +
							numberField(step.cache_read_tokens) +
							numberField(step.output_tokens);
						thoughtTokens += numberField(step.thinking_tokens);
					}
				} else if (update.step_type === "tool") {
					const info = isRecord(update.tool_info) ? update.tool_info : undefined;
					const name = update.tool_name ?? info?.name;
					if (name === "finish") continue;
					if (name !== "generate_image" || !turn.onImageTool) {
						throw new Error("agy reported an unexpected native tool. Stopping this request without replay.");
					}
					turn.onImageTool(
						update.state === "ERROR" || info?.error
							? "failed"
							: update.state === "DONE"
								? "completed"
								: "started",
					);
				}
			} else if (event.event === "result") {
				if (!isRecord(event.result)) throw new Error("agy returned an invalid terminal result.");
				result = event.result;
				// Failed headless auth can otherwise wait for a browser after the terminal result.
				if (result.status !== "SUCCESS") abort();
			}
		}
		const [code, stderr] = await Promise.all([child.exited, stderrPromise]);
		turn.signal?.throwIfAborted();
		if (
			/permissions\.allow|requires? (?:approval|permission)|permission (?:denied|required)|denied in headless/i.test(
				stderr,
			)
		) {
			turn.onPermissionDenied?.();
		}
		if (!result) throw new Error(stderr.trim() || `agy exited with code ${code} and no result.`);
		if (result.status !== "SUCCESS" || code !== 0) {
			const message = [result.error, result.message, result.response, stderr].find(
				(value): value is string => typeof value === "string" && Boolean(value.trim()),
			);
			throw new Error((message?.trim() || JSON.stringify(result)).slice(0, 2000));
		}
		observeSession(result.conversation_id);
		turn.signal?.throwIfAborted();
		if (!sessionId) throw new Error("agy returned no conversation ID.");
		const response = typeof result.response === "string" ? result.response : "";
		const hasText = /\S/.test(streamed);
		if (!turn.onImageTool && !hasText && !/\S/.test(response))
			throw new Error("agy returned an empty chat response.");
		const remaining = response.startsWith(streamed) ? response.slice(streamed.length) : hasText ? "" : response;
		if (remaining) turn.onText(remaining);
		turn.signal?.throwIfAborted();
		const usage = isRecord(result.usage) ? result.usage : undefined;
		const input = numberField(usage?.input_tokens);
		const output = numberField(usage?.output_tokens);
		const rawStop = [result.stop_reason, result.finish_reason, result.finished_reason, result.reason].find(
			value => typeof value === "string",
		);
		return {
			sessionId,
			stopReason: typeof rawStop === "string" && /max.?tokens|length/i.test(rawStop) ? "length" : "end_turn",
			contextTokens: contextTokens || input || undefined,
			usage: usage
				? {
						inputTokens: input,
						outputTokens: output,
						cachedReadTokens: numberField(usage.cache_read_tokens),
						cachedWriteTokens: numberField(usage.cache_write_tokens),
						totalTokens: numberField(usage.total_tokens) || input + output,
						thoughtTokens: numberField(usage.thinking_tokens) || thoughtTokens,
					}
				: undefined,
		};
	} catch (error) {
		if (child.exitCode === null) abort();
		await Promise.allSettled([child.exited, stderrPromise]);
		turn.signal?.throwIfAborted();
		throw error;
	} finally {
		clearTimeout(timeout);
		turn.signal?.removeEventListener("abort", abort);
	}
}
