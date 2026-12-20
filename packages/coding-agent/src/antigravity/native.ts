import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { accountsRoot, agyInvocation } from "./cli";
import { numberField } from "./parse";

export interface NativeUsage {
	inputTokens: number;
	outputTokens: number;
	cachedReadTokens: number;
	cachedWriteTokens: number;
	totalTokens: number;
	thoughtTokens: number;
}

export interface NativeResult {
	sessionId: string;
	stopReason: "end_turn" | "length";
	contextTokens?: number;
	usage?: NativeUsage;
}

export interface ToolEventDetail {
	args?: unknown;
	output?: unknown;
}

interface PrintOptions {
	model: string;
	effort?: string;
	signal?: AbortSignal;
	onText(delta: string): void;
	onTool?(name: string, success: boolean, detail?: ToolEventDetail): void;
	onActivity?(title: string): void;
	onPermissionDenied?(): void;
}

interface PrintRun extends PrintOptions {
	cwd: string;
	agent?: string;
	sandbox?: boolean;
	noTools?: boolean;
	onSession?(id: string): void;
	onToolStart?(): void;
}

export async function runCli(
	turn: PrintRun,
	home: string,
	prompt: string,
	attachmentDir?: string,
	previous?: string,
	replay?: string,
): Promise<NativeResult> {
	turn.signal?.throwIfAborted();
	const promptText = replay ? `${replay}\n\n---\n\n${prompt}` : prompt;
	const useStdin = Buffer.byteLength(promptText, "utf8") > 100_000;
	const args = useStdin
		? [
				"--model",
				turn.model,
				"--input-format",
				"stream-json",
				"--output-format",
				"stream-json",
				"--disable-slash-commands",
			]
		: [`-p=${promptText}`, "--model", turn.model, "--output-format", "stream-json", "--disable-slash-commands"];
	if (turn.effort) args.push("--effort", turn.effort);
	if (previous) args.push("--conversation", previous);
	const readOnly = turn.agent === "agy-readonly";
	if (turn.sandbox || readOnly) args.push("--sandbox");
	const agent = turn.agent ?? (turn.noTools ? "agy-chat" : undefined);
	if (agent) args.push("--agent", agent);
	if (readOnly) {
		args.push(
			"--no-server",
			"--settings",
			JSON.stringify({
				agentMode: "",
				toolPermission: "proceed-in-sandbox",
				permissions: { deny: ["write_file(*)", "mcp(*)", "unsandboxed(*)"] },
			}),
		);
	}
	if (attachmentDir) args.push("--add-dir", attachmentDir);
	const invocation = agyInvocation(args, home);
	let cmd = invocation.cmd;
	if (readOnly) {
		const bwrap = Bun.which("bwrap");
		if (!bwrap) throw new Error("Read-only search requires bubblewrap to protect the workspace.");
		// The CLI terminal sandbox normally mounts the workspace read-write.
		cmd = [bwrap, "--die-with-parent", "--dev-bind", "/", "/", "--ro-bind", turn.cwd, turn.cwd, "--", ...cmd];
	}
	const child = Bun.spawn(cmd, {
		cwd: turn.cwd,
		env: invocation.env,
		stdin: useStdin ? "pipe" : "ignore",
		stdout: "pipe",
		stderr: "pipe",
		signal: turn.signal,
		timeout: 60 * 60_000,
	});
	if (useStdin && child.stdin) {
		child.stdin.write(`${JSON.stringify({ event: "user", message: { content: promptText } })}\n`);
		child.stdin.end();
	}
	const stderrPromise = Bun.readableStreamToText(child.stderr as ReadableStream<Uint8Array>);
	const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let emitted = false;
	let conversationId = "";
	let contextTokens = 0;
	let thoughtTokens = 0;
	let lastActivity = "";
	const activity = (title: string) => {
		if (lastActivity === title) return;
		lastActivity = title;
		turn.onActivity?.(title);
	};
	let result: Record<string, unknown> | undefined;

	const handle = (line: string) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (!isRecord(parsed)) return;
		const eventName = typeof parsed.event === "string" ? parsed.event : "";
		if (eventName === "init" && typeof parsed.conversation_id === "string") {
			conversationId = parsed.conversation_id;
			turn.onSession?.(conversationId);
			activity("waiting for a response");
		}
		const update = isRecord(parsed.step_update) ? parsed.step_update : undefined;
		if (eventName === "step_update" && update) {
			if (typeof update.conversation_id === "string") conversationId = update.conversation_id;
			const toolInfo = isRecord(update.tool_info) ? update.tool_info : undefined;
			if (update.step_type === "agent_response") {
				if (typeof update.text_delta === "string" && update.text_delta) {
					emitted = true;
					activity("responding");
					turn.onText(update.text_delta);
				}
				const step = isRecord(update.usage) ? update.usage : undefined;
				if (update.state === "DONE" && step) {
					contextTokens =
						numberField(step.input_tokens) +
						numberField(step.cache_read_tokens) +
						numberField(step.output_tokens);
					thoughtTokens += numberField(step.thinking_tokens);
					if (thoughtTokens) activity(`${thoughtTokens} reasoning tokens`);
				}
			} else if (update.step_type === "tool") {
				const rawName = update.tool_name ?? toolInfo?.name;
				const name = typeof rawName === "string" && /^[\w.:-]{1,96}$/.test(rawName) ? rawName : "tool";
				const done = update.state === "DONE";
				const failed = update.state === "ERROR" || Boolean(toolInfo?.error);
				const state = failed ? "failed" : done ? "done" : "running";
				turn.onToolStart?.();
				activity(`${name} · ${state}${thoughtTokens ? ` · ${thoughtTokens} reasoning tokens` : ""}`);
				if (done || failed)
					turn.onTool?.(name, !failed, {
						args: toolInfo?.parameters,
						output: toolInfo?.output,
					});
			}
		}
		if (eventName === "result" && isRecord(parsed.result)) {
			result = parsed.result;
			if (typeof result.conversation_id === "string") conversationId = result.conversation_id;
			if (result.status !== "SUCCESS") {
				// An auth error can otherwise sit waiting for a browser login timeout after printing its terminal result.
				try {
					child.kill();
				} catch {}
			}
		}
	};

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
				const line = buffer.slice(0, index).trim();
				buffer = buffer.slice(index + 1);
				if (line) handle(line);
			}
		}
		buffer += decoder.decode();
		if (buffer.trim()) handle(buffer.trim());
	} catch (error) {
		child.kill();
		await Promise.allSettled([child.exited, stderrPromise]);
		if (turn.signal?.aborted) throw new DOMException("Cancelled.", "AbortError");
		throw error;
	}
	const [code, stderr] = await Promise.all([child.exited, stderrPromise]);
	if (turn.signal?.aborted) throw new DOMException("Cancelled.", "AbortError");
	if (!result) throw new Error(stderr.trim() || `agy exited with code ${code} and no result.`);
	if (result.status !== "SUCCESS" || code !== 0) {
		const message =
			typeof result.error === "string"
				? result.error
				: typeof result.message === "string"
					? result.message
					: typeof result.response === "string" && result.response.trim()
						? result.response.trim()
						: JSON.stringify(result);
		throw new Error(String(message).slice(0, 2000));
	}
	if (
		/permissions\.allow|requires? (?:approval|permission)|permission (?:denied|required)|denied in headless/i.test(
			stderr,
		)
	) {
		turn.onPermissionDenied?.();
	}
	if (!emitted && typeof result.response === "string" && result.response) turn.onText(result.response);
	const usage = isRecord(result.usage) ? result.usage : undefined;
	const input = numberField(usage?.input_tokens);
	const output = numberField(usage?.output_tokens);
	const rawStop = [result.stop_reason, result.finish_reason, result.reason].find(value => typeof value === "string");
	const stopReason = typeof rawStop === "string" && /max.?tokens|length/i.test(rawStop) ? "length" : "end_turn";
	return {
		sessionId: conversationId || (typeof result.conversation_id === "string" ? result.conversation_id : ""),
		stopReason,
		contextTokens: contextTokens || input || undefined,
		usage: usage
			? {
					inputTokens: input,
					outputTokens: output,
					cachedReadTokens: numberField(usage.cache_read_tokens),
					cachedWriteTokens: 0,
					totalTokens: numberField(usage.total_tokens) || input + output,
					thoughtTokens: numberField(usage.thinking_tokens) || thoughtTokens,
				}
			: undefined,
	};
}

export async function lockAccount(id: string, signal?: AbortSignal) {
	signal?.throwIfAborted();
	const lockDir = join(accountsRoot, "locks");
	mkdirSync(lockDir, { recursive: true, mode: 0o700 });
	const fd = openSync(join(lockDir, `${id}.lock`), "a", 0o600);
	try {
		const lock = Bun.spawn([Bun.which("flock") ?? "/usr/bin/flock", "-x", "0"], {
			stdin: fd,
			stdout: "ignore",
			stderr: "ignore",
			signal,
		});
		const code = await lock.exited;
		signal?.throwIfAborted();
		if (code !== 0) throw new Error("Could not lock the agy account.");
		return () => closeSync(fd);
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}
