import { ToolError, toWorkerErrorPayload } from "../../tools/tool-errors";
import type { EvalDisplayOutput } from "../types";

export interface EvalPreludeSource {
	name: string;
	exports: string[];
	source: string;
}

export interface SessionSnapshot {
	cwd: string;
	sessionId: string;
	/**
	 * On-disk roots the helpers substitute for internal-URL schemes
	 * (e.g. `{ local: "/…/artifacts/local" }`). Lets `read`/`write`
	 * accept `local://…` paths instead of writing a literal `local:/` directory.
	 */
	localRoots?: Record<string, string>;
	/** Enabled host-capability snippets projected for this JavaScript cell. */
	preludes?: EvalPreludeSource[];
	/** Selected package directory consulted only after the importing file's project. */
	packageRoot?: string;
	/** Model-visible description of the selected package environment. */
	packageEnvironment?: string;
}

export interface RunErrorPayload {
	name?: string;
	message: string;
	stack?: string;
	isAbort?: boolean;
	isToolError?: boolean;
}

/** Encode a thrown value for eval IPC; primitive throws carry only their message. */
export function evalErrorPayload(error: unknown): RunErrorPayload {
	return error instanceof Error ? toWorkerErrorPayload(error) : { message: String(error) };
}

/**
 * Why the host refused a tool call before starting it. Carried beside (never inside)
 * {@link RunErrorPayload} so errors thrown by a tool or write handler can never forge it.
 */
export type ToolCallRefusal = "run-finished" | "run-gone" | "run-interrupted";

export type ToolReply = { ok: true; value: unknown } | { ok: false; error: RunErrorPayload; refusal?: ToolCallRefusal };

/**
 * Diagnostic text when the host refuses a tool call for a run it no longer tracks: the cell ended
 * (or its session stopped) before the call arrived. Display-only; `write()` checks the typed
 * {@link ToolCallRefusal} on {@link ToolReply}, never this wording.
 */
export const RUN_GONE_MESSAGE =
	"Run no longer active: helper and tool calls must settle inside the cell that started them (a task left running after its cell cannot call tools)";
/** Diagnostic text when the host refuses a tool call for a cell that was interrupted before the call arrived. */
export const RUN_INTERRUPTED_MESSAGE = "Run was interrupted";

/** Error rebuilt in the worker when the host refused a tool call before running it. */
export class RunToolRefusedError extends Error {
	constructor(
		readonly refusal: ToolCallRefusal,
		message: string,
	) {
		super(message);
		this.name = "RunToolRefusedError";
	}
}

/** Rebuilds a {@link RunErrorPayload} as a thrown error on the receiving side: a {@link ToolError} when flagged, else an Error. */
export function errorFromRunPayload(payload: RunErrorPayload): Error {
	const ctor = payload.isToolError ? ToolError : Error;
	const error = new ctor(payload.message);
	if (payload.name) error.name = payload.name;
	if (payload.stack) error.stack = payload.stack;
	return error;
}

/** Rebuilds a failed {@link ToolReply}, keeping its host refusal tag when the call never ran. */
export function errorFromToolReply(reply: Extract<ToolReply, { ok: false }>): Error {
	if (!reply.refusal) return errorFromRunPayload(reply.error);
	const error = new RunToolRefusedError(reply.refusal, reply.error.message);
	if (reply.error.stack) error.stack = reply.error.stack;
	return error;
}

/** Request to inspect or invoke the retained JavaScript tool registry. */
export type JsToolRequest =
	| { op: "describe"; names: string[] }
	| { op: "call"; name: string; args: Record<string, unknown> };

/** A run's touch log (`eval/touch-log.ts`) and the staged hook directory it logs with (`eval/touch-hook`). */
export interface RunTouchLog {
	sock: string;
	id: string;
	hook: string;
}

export type WorkerInbound =
	| { type: "init"; snapshot: SessionSnapshot }
	| {
			type: "run";
			runId: string;
			code: string;
			filename: string;
			snapshot: SessionSnapshot;
			/** Where the run logs what it changes (`shared/file-tracking.ts`). */
			touchLog?: RunTouchLog;
	  }
	| ({ type: "tool"; runId: string } & JsToolRequest)
	| { type: "tool-reply"; id: string; reply: ToolReply }
	| { type: "close" };

export type WorkerOutbound =
	| { type: "ready" }
	| { type: "init-failed"; error: RunErrorPayload }
	| { type: "text"; runId: string; chunk: string }
	| { type: "display"; runId: string; output: EvalDisplayOutput }
	| { type: "tool-call"; id: string; runId: string; name: string; args: unknown }
	/** The cell's abort signal for tool call `id` fired: the host aborts that call's controller. */
	| { type: "tool-cancel"; id: string; runId: string }
	/** `value` carries a tool-bridge envelope (`describe`/`call`); cell runs omit it. */
	| { type: "result"; runId: string; ok: true; value?: unknown }
	| { type: "result"; runId: string; ok: false; error: RunErrorPayload }
	| { type: "log"; level: "debug" | "warn" | "error"; msg: string; meta?: Record<string, unknown> }
	| { type: "closed" };

/**
 * First raw message a Bun Worker host posts to its worker (worker-thread mode only): the port the
 * worker sends every {@link WorkerOutbound} on instead of `parentPort`. A terminated Bun Worker drops
 * its undelivered `parentPort` messages, but what sits on this port stays readable, so the host
 * still hands a killed cell's last output to its run. Consumed by `worker-entry.ts`; never reaches
 * `WorkerCore`.
 */
export interface WorkerOutboxMessage {
	type: "outbox";
	port: MessagePort;
}

export interface Transport {
	send(msg: WorkerOutbound): void;
	onMessage(handler: (msg: WorkerInbound) => void): () => void;
	close(): void;
}
