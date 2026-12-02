import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { type AdvisorAgent, AdvisorRuntime, type AdvisorRuntimeHost } from "../../src/advisor";

export type PromptInput = string | AgentMessage[];

/** Poll until the drain loop reaches the asserted state — waitForCatchup
 *  releases IMMEDIATELY on advisor failure (the primary must never park on a
 *  failing advisor), so failure-path tests cannot use it as a settle barrier. */
export async function settleUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Advisor did not settle within ${timeoutMs}ms`);
		await new Promise<void>(resolve => setImmediate(resolve));
	}
}

export function promptText(input: PromptInput): string {
	if (typeof input === "string") return input;
	return input
		.map(m => {
			const c = (m as { content?: unknown }).content;
			if (typeof c === "string") return c;
			if (Array.isArray(c)) return c.map((b: unknown) => (b as { text?: string }).text ?? "").join("\n");
			return String(m);
		})
		.join("\n");
}

/** High-entropy secret with no repeated 8-char window, so any surviving window is a leak. */
export function distinctSecret(length: number): string {
	let secret = "";
	for (let i = 0; secret.length < length; i++) secret += Bun.hash(`secret-${i}`).toString(36);
	return secret.slice(0, length);
}

/** 8-char windows of `secret` present in `text`: a truncation cut leaks a secret as fragments, not whole. */
export function leakedSecretPieces(text: string, secret: string): string[] {
	const pieces: string[] = [];
	for (let i = 0; i + 8 <= secret.length; i++) {
		const piece = secret.slice(i, i + 8);
		if (text.includes(piece)) pieces.push(piece);
	}
	return pieces;
}

export function user(content: string, timestamp = 1, extra: Record<string, unknown> = {}): AgentMessage {
	return { role: "user", content, timestamp, ...extra } as AgentMessage;
}

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Assistant message with mock provider metadata; a string becomes one text block. */
export function assistant(
	content: string | AssistantMessage["content"],
	extra: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		api: "mock",
		provider: "mock",
		model: "mock",
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: 1,
		...extra,
	} as AssistantMessage;
}

export function toolResult(
	toolCallId: string,
	toolName: string,
	text: string,
	extra: Record<string, unknown> = {},
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 1,
		...extra,
	} as ToolResultMessage;
}

export function toolCall(
	id: string,
	name: string,
	args: Record<string, unknown>,
	extra: Partial<AssistantMessage> = {},
): AssistantMessage {
	return assistant([{ type: "toolCall", id, name, arguments: args }], { stopReason: "toolUse", ...extra });
}

export function custom(customType: string, content: unknown, extra: Record<string, unknown> = {}): AgentMessage {
	return { role: "custom", customType, content, display: false, timestamp: 1, ...extra } as AgentMessage;
}

/** Transcript entry of a role the typed builders don't cover (bashExecution, fileMention, ...). */
export function entry(role: string, fields: Record<string, unknown>): AgentMessage {
	return { role, timestamp: 1, ...fields } as unknown as AgentMessage;
}

export type HarnessAgent = AdvisorAgent & { state: { messages: AgentMessage[]; error?: string } };

export interface AdvisorHarness {
	/** Live primary transcript returned by `snapshotMessages`. */
	messages: AgentMessage[];
	/** Every `agent.prompt` input, in order. */
	inputs: PromptInput[];
	/** Errors passed to `host.notifyFailure`. */
	failures: unknown[];
	/** Errors passed to `host.onTurnError` (only when the host does not override it). */
	turnErrors: unknown[];
	/** Counts passed to `agent.rollbackTo` (only with `rollback`/`stateful`). */
	rollbacks: number[];
	resets: number;
	agent: HarnessAgent;
	runtime: AdvisorRuntime;
	/** Rendered text of prompt `i` (default: the last one). */
	sent(i?: number): string;
	/** Append messages (strings become user turns) and end the primary turn. */
	turn(...msgs: Array<AgentMessage | string>): void;
	/** `turn`, then wait until the advisor caught up. */
	review(...msgs: Array<AgentMessage | string>): Promise<void>;
}

export interface HarnessOptions {
	/** Initial primary transcript; strings become user turns. Default: one user turn "first". */
	messages?: Array<AgentMessage | string>;
	/** Advisor turn body, run after the input is recorded. */
	prompt?: (input: PromptInput, h: AdvisorHarness) => unknown;
	/** Append this assistant reply (string → text block) to advisor state after each prompt. */
	reply?: string | AssistantMessage;
	host?: Partial<AdvisorRuntimeHost> | ((h: AdvisorHarness) => Partial<AdvisorRuntimeHost>);
	retryDelayMs?: number;
	/** Model the real Agent's reset (and rollbackTo): truncate `state.messages` and clear `state.error`. */
	stateful?: boolean;
	/** Install `rollbackTo`; defaults to `stateful`. */
	rollback?: boolean;
	/** Initial advisor-side transcript. */
	advisorMessages?: AgentMessage[];
	agent?: Partial<AdvisorAgent>;
}

/** Wires an `AdvisorRuntime` to a scripted advisor agent and a mutable primary transcript. */
export function advisorHarness(opts: HarnessOptions = {}): AdvisorHarness {
	const messages = (opts.messages ?? ["first"]).map((m, i) => (typeof m === "string" ? user(m, i + 1) : m));
	const state: HarnessAgent["state"] = { messages: opts.advisorMessages ?? [] };
	const agent: HarnessAgent = {
		prompt: async input => {
			h.inputs.push(input);
			await opts.prompt?.(input, h);
			if (opts.reply !== undefined) {
				state.messages.push(typeof opts.reply === "string" ? assistant(opts.reply) : opts.reply);
			}
		},
		abort: () => {},
		reset: () => {
			h.resets++;
			if (!opts.stateful) return;
			state.messages.length = 0;
			state.error = undefined;
		},
		...((opts.rollback ?? opts.stateful) && {
			rollbackTo: (count: number) => {
				h.rollbacks.push(count);
				state.messages.length = Math.min(count, state.messages.length);
				state.error = undefined;
			},
		}),
		...opts.agent,
		state,
	};
	const h: AdvisorHarness = {
		messages,
		inputs: [],
		failures: [],
		turnErrors: [],
		rollbacks: [],
		resets: 0,
		agent,
		// Assigned below: the host factory receives the harness before the runtime exists.
		runtime: null!,
		sent: (i = h.inputs.length - 1) => promptText(h.inputs.at(i) ?? ""),
		turn: (...msgs) => {
			for (const m of msgs) messages.push(typeof m === "string" ? user(m, messages.length + 1) : m);
			h.runtime.onTurnEnd(messages);
		},
		review: async (...msgs) => {
			h.turn(...msgs);
			await h.runtime.waitForCatchup(1_000, 1);
		},
	};
	const host = typeof opts.host === "function" ? opts.host(h) : opts.host;
	h.runtime = new AdvisorRuntime(
		agent,
		{
			snapshotMessages: () => messages,
			notifyFailure: error => h.failures.push(error),
			onTurnError: error => {
				h.turnErrors.push(error);
			},
			...host,
		},
		opts.retryDelayMs,
	);
	return h;
}
