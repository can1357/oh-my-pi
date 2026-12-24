/** Messages between the session's thread and the process that runs isolated `tool_call` handlers. */
import type { ToolCallEvent, ToolCallEventResult } from "./types";

/** `argv` selector that starts the CLI as an isolated handler process. */
export const ISOLATED_HANDLER_WORKER_ARG = "__omp_worker_isolated_handler";

/** One event for the handler exported by `module`. */
export interface IsolatedHandlerRequest {
	id: number;
	/** Absolute path of the handler module; one process serves one module. */
	module: string;
	event: ToolCallEvent;
	cwd: string;
}

/** The handler's answer to the request with the same `id`. */
export type IsolatedHandlerResponse =
	| { id: number; ok: true; result: ToolCallEventResult | undefined }
	| { id: number; ok: false; error: string };
