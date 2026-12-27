/**
 * Live terminal cards for bash calls. The command runs in omp's embedded shell; the client only
 * draws its output.
 *
 * ACP v1 has no standard messages for agent-owned terminals (v2 adds `terminal_update`), so this
 * speaks the `_meta` extension Zed, claude-agent-acp and codex-acp share: `terminal_info` on the
 * `tool_call` creates the terminal (an update cannot), then `terminal_output` appends and
 * `terminal_exit` ends it on `tool_call_update`s.
 */
import * as path from "node:path";
import type { ClientCapabilities, SessionUpdate, ToolCallContent } from "@oh-my-pi/pi-utils/acp";
import type { AgentSessionEvent } from "../../session/agent-session";
import { type BashToolDetails, formatTimeoutNotice } from "../../tools/details/bash";

/**
 * Output kept when a command prints faster than updates go out; older output is skipped. Trimmed only
 * at twice this size, so a flood does not copy the buffer on every chunk.
 */
const MAX_PENDING_CHARS = 32 * 1024;

/** Chunks inside this window go out as one update. */
const FLUSH_MS = 50;

/**
 * One terminal control: a CSI sequence (final byte captured), a string sequence such as OSC with its
 * payload, any other escape, or a control character other than tab, newline and carriage return.
 */
const CONTROL =
	/\x1b(?:\[[0-?]*[ -/]*([@-~])|[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[0-~])|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f-\x9f]/g;

/** An escape sequence the chunk ends inside of. */
const UNFINISHED_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*|[\]PX^_][^\x07\x1b]*\x1b?|[ -/]*)$/;

/** Longest unfinished escape kept whole; a longer one keeps only its introducer, enough to drop the rest. */
const MAX_ESCAPE_CHARS = 4096;

/**
 * CSI finals a card may use: color (`m`), erase and cursor moves. The rest, and every string sequence,
 * reach past the card (clipboard, title, modes, replies), which a command's output must not do.
 */
const DRAWING_FINALS = "mJKABCDEFGH";

type ToolCallUpdateMessage = Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }>;

interface DisplayTerminal {
	/** Not the call id: providers reuse those, and a client would append to the earlier terminal. */
	readonly id: string;
	readonly toolCallId: string;
	/** `pending` until the client got the `tool_call` that creates it. */
	state: "pending" | "open" | "closed";
	/** Drawable output not sent yet. */
	pending: string;
	/** Start of an escape sequence the next chunk completes. */
	unfinished: string;
	timer: NodeJS.Timeout | undefined;
	/** The bash run feeding it took its writer. */
	claimed: boolean;
	streamed: boolean;
	endsWithNewline: boolean;
}

export class AcpDisplayTerminals {
	readonly #terminals = new Map<string, DisplayTerminal>();
	readonly #outputKey: "terminal_output" | "terminal_output_delta";
	readonly #send: (update: ToolCallUpdateMessage) => void;

	/** `undefined` when the client draws no display terminals: its bash calls show plain text. */
	static create(
		capabilities: ClientCapabilities | undefined,
		send: (update: ToolCallUpdateMessage) => void,
	): AcpDisplayTerminals | undefined {
		const meta = capabilities?._meta;
		// A client with the delta key replaces the whole output on `terminal_output`; others append.
		if (meta?.terminal_output_delta === true) return new AcpDisplayTerminals("terminal_output_delta", send);
		return meta?.terminal_output === true ? new AcpDisplayTerminals("terminal_output", send) : undefined;
	}

	constructor(outputKey: "terminal_output" | "terminal_output_delta", send: (update: ToolCallUpdateMessage) => void) {
		this.#outputKey = outputKey;
		this.#send = send;
	}

	/** Writer for a bash run's raw output. Safe before the call's start event was handled. */
	openOutput(toolCallId: string): (chunk: string) => void {
		const current = this.#terminals.get(toolCallId);
		const terminal = current && !current.claimed && current.state !== "closed" ? current : this.#add(toolCallId);
		terminal.claimed = true;
		return chunk => this.#write(terminal, chunk);
	}

	/** Puts the call's terminal into the update the event mapper built for `event`. */
	apply(event: AgentSessionEvent, update: SessionUpdate, cwd: string): void {
		if (event.type === "tool_execution_start" && update.sessionUpdate === "tool_call") {
			const args = (event.args ?? {}) as { cwd?: unknown; name?: unknown };
			// A named call starts a service, whose output lives in `proc://`.
			if (event.toolName !== "bash" || (typeof args.name === "string" && args.name.trim())) return;
			const current = this.#terminals.get(event.toolCallId);
			const terminal = current?.state === "pending" ? current : this.#add(event.toolCallId);
			update.content = [{ type: "terminal", terminalId: terminal.id }];
			update._meta = {
				...update._meta,
				terminal_info: {
					terminal_id: terminal.id,
					cwd: typeof args.cwd === "string" && !args.cwd.includes("://") ? path.resolve(cwd, args.cwd) : cwd,
				},
			};
			return;
		}
		if (update.sessionUpdate !== "tool_call_update") return;
		if (event.type !== "tool_execution_update" && event.type !== "tool_execution_end") return;
		const terminal = this.#terminals.get(event.toolCallId);
		if (!terminal || terminal.state === "pending") return;

		// The terminal shows the text; images and diffs still need their own blocks.
		const rich = (update.content ?? []).filter(
			(item: ToolCallContent) => !(item.type === "content" && item.content.type === "text"),
		);
		update.content = [{ type: "terminal", terminalId: terminal.id }, ...rich];
		if (terminal.state === "closed") return;

		this.#flush(terminal);
		const result = (event.type === "tool_execution_end" ? event.result : event.partialResult) as
			| { content?: unknown; details?: BashToolDetails }
			| undefined;
		const details = result?.details;
		const job = details?.async;
		if (event.type === "tool_execution_update" && (!job || job.state === "running")) {
			// Every progress frame repeats the output so far, which the terminal already has: tens of
			// megabytes for a chatty command. The final update keeps its result.
			delete update.rawOutput;
			return;
		}

		const running = job?.state === "running";
		let text = "";
		if (!terminal.streamed && !running) {
			// Nothing was streamed: refused before it ran, printed nothing, or its output is redacted.
			text = resultText(result?.content);
		} else if (running) {
			text = `[running in the background as ${job.jobId}]\n`;
		} else if (details?.timedOut) {
			text = `[${formatTimeoutNotice(details.timeoutSeconds === undefined ? undefined : details.timeoutSeconds * 1000)}]\n`;
		}
		if (terminal.streamed && text && !terminal.endsWithNewline) text = `\n${text}`;
		const meta: Record<string, unknown> = { ...update._meta };
		if (text) {
			meta[this.#outputKey] = { terminal_id: terminal.id, data: text };
			terminal.endsWithNewline = text.endsWith("\n");
		}
		if (!running) {
			const failed = event.type === "tool_execution_end" ? event.isError : job?.state !== "completed";
			meta.terminal_exit = {
				terminal_id: terminal.id,
				exit_code: details?.exitCode ?? (failed ? null : 0),
				signal: null,
			};
			terminal.state = "closed";
		}
		update._meta = meta;
	}

	/** The client was sent the `tool_call` of `toolCallId`: its terminal exists, so release held output. */
	announced(toolCallId: string): void {
		const terminal = this.#terminals.get(toolCallId);
		if (terminal?.state !== "pending") return;
		terminal.state = "open";
		this.#flush(terminal);
	}

	/** Ends every open terminal: updates stop with the prompt turn, so nothing later could. */
	closeAll(): void {
		for (const terminal of this.#terminals.values()) this.#close(terminal);
		this.#terminals.clear();
	}

	#add(toolCallId: string): DisplayTerminal {
		const replaced = this.#terminals.get(toolCallId);
		if (replaced) this.#close(replaced);
		const terminal: DisplayTerminal = {
			id: crypto.randomUUID(),
			toolCallId,
			state: "pending",
			pending: "",
			unfinished: "",
			timer: undefined,
			claimed: false,
			streamed: false,
			endsWithNewline: true,
		};
		this.#terminals.set(toolCallId, terminal);
		return terminal;
	}

	#close(terminal: DisplayTerminal): void {
		const wasOpen = terminal.state === "open";
		if (wasOpen) this.#flush(terminal);
		terminal.state = "closed";
		terminal.pending = "";
		if (wasOpen) {
			this.#sendMeta(terminal, { terminal_exit: { terminal_id: terminal.id, exit_code: null, signal: null } });
		}
	}

	#write(terminal: DisplayTerminal, chunk: string): void {
		if (terminal.state === "closed") return;
		let text = terminal.unfinished + chunk;
		const cut = UNFINISHED_ESCAPE.exec(text)?.index ?? text.length;
		terminal.unfinished = text.slice(cut);
		if (terminal.unfinished.length > MAX_ESCAPE_CHARS) terminal.unfinished = terminal.unfinished.slice(0, 2);
		text = text
			.slice(0, cut)
			.replace(CONTROL, (sequence: string, final: string | undefined) =>
				final && DRAWING_FINALS.includes(final) ? sequence : "",
			);
		if (!text) return;
		terminal.pending += text;
		if (terminal.pending.length > 2 * MAX_PENDING_CHARS) {
			// Resume at a line start, so the cut lands inside neither a line nor an escape sequence.
			const kept = terminal.pending.slice(-MAX_PENDING_CHARS);
			terminal.pending = `\x1b[0m[… output skipped]\n${kept.slice(kept.indexOf("\n") + 1)}`;
		}
		if (terminal.state === "open") terminal.timer ??= setTimeout(() => this.#flush(terminal), FLUSH_MS);
	}

	#flush(terminal: DisplayTerminal): void {
		clearTimeout(terminal.timer);
		terminal.timer = undefined;
		const data = terminal.pending;
		if (!data) return;
		terminal.pending = "";
		terminal.streamed = true;
		terminal.endsWithNewline = data.endsWith("\n");
		this.#sendMeta(terminal, { [this.#outputKey]: { terminal_id: terminal.id, data } });
	}

	#sendMeta(terminal: DisplayTerminal, meta: Record<string, unknown>): void {
		this.#send({ sessionUpdate: "tool_call_update", toolCallId: terminal.toolCallId, _meta: meta });
	}
}

function resultText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.map((block: { type?: unknown; text?: unknown }) =>
			block.type === "text" && typeof block.text === "string" ? block.text : "",
		)
		.filter(Boolean)
		.join("\n");
}
