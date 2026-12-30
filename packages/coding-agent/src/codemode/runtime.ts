/**
 * The QuickJS sandbox behind the `codemode` tool.
 *
 * Scripts run in `@earendil-works/pi-codemode` (`CodemodeSandbox`): one worker thread and one
 * fresh QuickJS VM per execution, with no fs, network, `Bun`, `process`, `require` or timers —
 * the only capability is calling the tools injected here. Each nested tool call crosses back to
 * the host as JSON and runs through the same `callSessionTool` path as an `eval` cell: argument
 * validation, the approval wrapper, extension `tool_call` hooks, ACP permission, and todo
 * persistence all apply exactly as for a direct call. Only the script's output reaches the model.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Worker } from "node:worker_threads";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { isRecord, workerHostEntry } from "@oh-my-pi/pi-utils";
import {
	CodemodeSandboxBase,
	type CodemodeError,
	type CodemodeOutputItem,
	type CodemodeResult,
	type CodemodeTool,
	comparableName,
	findToolNamed,
	loadQuickJSWasm,
	parseCodemodeSource,
	pendingNamespaceOf,
} from "@earendil-works/pi-codemode";
import type { HostToWorkerMessage, VmStartData } from "@earendil-works/pi-codemode/portable";
import { CODEMODE_WORKER_ARG } from "../cli/worker-selectors";
import { discover, DISCOVERY_GLOBALS, namedNamespaces } from "@earendil-works/pi-codemode/discovery";
import { EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP } from "../eval/bridge-timeout";
import { callSessionTool } from "../eval/js/tool-bridge";
import { isEvalBridgeToolCallable } from "../eval/tool-bridge-policy";
import { mcpToolRoute } from "../mcp/namespaces";
import { cfgMcpNamespaceThreshold } from "../mcp/settings";
import { createMCPToolName } from "../mcp/tool-bridge";
import { outputMeta } from "../tools/output-meta";
import { saveOutputArtifact, truncateMiddle } from "../tools/streaming-output";
import type { ToolSession } from "../tools";
import { formatTimeoutClampNotice } from "../tools/details/bash";
import { formatOutputNotice, type OutputMeta } from "../tools/output-meta-format";
import { cfgToolsCodemodeMaxToolCalls, cfgToolsCodemodeMaxWorkers, cfgToolsMaxTimeout } from "../tools/settings";
import { clampTimeout } from "../tools/tool-timeouts";
import {
	type CodemodeCallable,
	type CodemodeCatalogSnapshot,
	buildCodemodeCatalog,
	CODEMODE_DEFAULT_MAX_OUTPUT_TOKENS,
} from "./catalog";
import { embeddedQuickJSWasmPath } from "./embedded-wasm";

/** Name the model calls the tool by. */
export const CODEMODE_TOOL_NAME = "codemode";

/** Custom entry type holding one script's `store()` writes; each branch sees its own values. */
export const CODEMODE_STORE_ENTRY_TYPE = "codemode-store";

/** Heap limit for one VM. A runaway script fails with `InternalError: out of memory` instead of taking the session down. */
const CODEMODE_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

/** Shared across sessions: one script per slot; a cancelled worker still exiting holds its slot. */
const DEFAULT_MAX_CODEMODE_WORKERS = 2;
const CODEMODE_WORKER_WAIT_MS = 60_000;
let activeCodemodeWorkers = 0;
interface CodemodeWorkerWaiter {
	grant: () => void;
	maxWorkers: number;
}
const codemodeWorkerWaiters: CodemodeWorkerWaiter[] = [];
/** Scripts started below a slot holder (e.g. a nested `task` subagent) bypass the root cap. */
const codemodeSlotContext = new AsyncLocalStorage<true>();

function admitCodemodeWorkers(): void {
	while (codemodeWorkerWaiters.length > 0) {
		const waiter = codemodeWorkerWaiters[0];
		if (activeCodemodeWorkers >= waiter.maxWorkers) return;
		activeCodemodeWorkers++;
		codemodeWorkerWaiters.shift()?.grant();
	}
}

function maxCodemodeWorkers(session?: ToolSession): number {
	const configured = session ? cfgToolsCodemodeMaxWorkers.get(session.settings) : undefined;
	if (configured !== undefined && Number.isFinite(configured) && configured > 0) return Math.floor(configured);
	return DEFAULT_MAX_CODEMODE_WORKERS;
}

function releaseCodemodeWorker(): void {
	activeCodemodeWorkers--;
	admitCodemodeWorkers();
}

/** Reserve one worker slot, waiting in arrival order while all are taken. */
function reserveCodemodeWorker(
	signal: AbortSignal | undefined,
	timeoutMs: number,
	maxWorkers: number,
	nested = false,
): Promise<"reserved" | "aborted" | "timeout"> {
	if (signal?.aborted) return Promise.resolve("aborted");
	if (nested) {
		activeCodemodeWorkers++;
		return Promise.resolve("reserved");
	}
	const { promise, resolve } = Promise.withResolvers<"reserved" | "aborted" | "timeout">();
	const settle = (outcome: "reserved" | "aborted" | "timeout") => {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		const index = codemodeWorkerWaiters.findIndex(waiter => waiter.grant === grant);
		if (index >= 0) codemodeWorkerWaiters.splice(index, 1);
		resolve(outcome);
	};
	const grant = () => settle("reserved");
	const onAbort = () => settle("aborted");
	const timer = setTimeout(() => settle("timeout"), timeoutMs);
	codemodeWorkerWaiters.push({ grant, maxWorkers });
	signal?.addEventListener("abort", onAbort, { once: true });
	admitCodemodeWorkers();
	return promise;
}

/**
 * A script's own runtime deadline. Host waits (approval prompts, nested tools) pause it, so a
 * slow user or a nested `task` does not kill a script that is merely waiting for a result.
 */
class CodemodeDeadlineController {
	readonly #controller = new AbortController();
	readonly #initialMs: number;
	#remainingMs: number;
	#startedAt = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#pauseDepth = 0;
	#fired = false;
	#disposed = false;

	constructor(ms: number) {
		this.#initialMs = Math.max(1, Math.round(ms));
		this.#remainingMs = this.#initialMs;
		this.#arm();
	}

	get signal(): AbortSignal {
		return this.#controller.signal;
	}

	get fired(): boolean {
		return this.#fired;
	}

	pause(): void {
		if (this.#fired || this.#disposed) return;
		this.#pauseDepth++;
		if (this.#pauseDepth === 1) this.#stopTimer();
	}

	resume(): void {
		if (this.#fired || this.#disposed || this.#pauseDepth === 0) return;
		this.#pauseDepth--;
		if (this.#pauseDepth === 0) this.#arm();
	}

	dispose(): void {
		this.#disposed = true;
		this.#stopTimer();
	}

	#arm(): void {
		if (this.#fired || this.#disposed || this.#pauseDepth > 0) return;
		this.#startedAt = performance.now();
		this.#timer = setTimeout(() => this.#fire(), this.#remainingMs);
	}

	#stopTimer(): void {
		if (!this.#timer) return;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#remainingMs = Math.max(0, this.#remainingMs - (performance.now() - this.#startedAt));
	}

	#fire(): void {
		if (this.#fired || this.#disposed) return;
		this.#fired = true;
		this.#timer = undefined;
		this.#controller.abort(new Error(`Execution timed out after ${this.#initialMs} ms`));
	}
}

/** A script's `store()` writes as persisted on the branch. */
export interface CodemodeStoreEntryData {
	set: Record<string, unknown>;
	delete: string[];
}

function isStoreEntryData(data: unknown): data is CodemodeStoreEntryData {
	return (
		isRecord(data) &&
		isRecord(data.set) &&
		Array.isArray(data.delete) &&
		data.delete.every(key => typeof key === "string")
	);
}

/** Values of `load()`: the `codemode-store` entries on the branch, applied from the root. */
export function readCodemodeStore(
	branch: readonly { type: string; customType?: string; data?: unknown }[],
): Record<string, unknown> {
	const store = new Map<string, unknown>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== CODEMODE_STORE_ENTRY_TYPE || !isStoreEntryData(entry.data)) {
			continue;
		}
		for (const key of entry.data.delete) store.delete(key);
		for (const [key, value] of Object.entries(entry.data.set)) store.set(key, value);
	}
	return Object.fromEntries(store);
}

/** One nested call a script made, as the outer result's details report it. */
export interface CodemodeNestedCall {
	/** Tool call id of the nested call, `<codemode call id>/<n>`. */
	id: string;
	name: string;
	/** Compact JSON of the arguments, truncated for display. */
	args: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	/** Error text, truncated for display. */
	error?: string;
	/** Usage of a nested `task` call, so session stats count it once. */
	usage?: unknown;
}

export type CodemodeFailureKind = "script" | "timeout" | "aborted" | "sandbox";

export interface CodemodeToolDetails {
	calls: CodemodeNestedCall[];
	/** Aggregated usage of nested `task` calls; also read by session stats. */
	usage?: unknown;
	/** Output metadata when the outer result was spilled/truncated. */
	meta?: OutputMeta;
	/** Timeout-clamp notice when the script's `timeout_ms` was clamped to the tool's range or `tools.maxTimeout`. */
	notice?: string;
	/** Nested call budget in force for this execution: 0 means unlimited. */
	maxToolCalls?: number;
	/** Set when the script's own output passed `max_output_tokens`: the budget that applied. */
	outputTruncated?: { maxOutputTokens: number };
	/** Why the script failed, when `isError` is set. */
	failureKind?: CodemodeFailureKind;
}

/** Nested call budget for one script: `tools.codemodeMaxToolCalls`, 0 meaning unlimited. */
export function resolveCodemodeMaxToolCalls(session: ToolSession | undefined): number {
	const value = session ? cfgToolsCodemodeMaxToolCalls.get(session.settings) : 0;
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Resolved deadline of one script: the tool default, a script's `timeout_ms`, both clamped to `tools.maxTimeout`. */
export interface CodemodeDeadline {
	/** Deadline in milliseconds, including time spent waiting for a worker. */
	deadlineMs: number;
	/** The script's `timeout_ms` is advertised only after clamping when it changed. */
	notice?: string;
}

/**
 * Resolve one script's deadline the way `eval` resolves a cell's timeout: an omitted `timeout_ms`
 * uses the tool default (`TOOL_TIMEOUTS.codemode.default`), a script's `timeout_ms` is clamped to
 * the tool's `min`–`max` range, and `tools.maxTimeout` caps both. A clamped request carries the
 * same `[timeout clamped: Xs → Ys]` notice eval and bash emit.
 */
export function resolveCodemodeDeadline(session: ToolSession | undefined, requestedMs?: number): CodemodeDeadline {
	const maxTimeout = session ? cfgToolsMaxTimeout.get(session.settings) : undefined;
	if (requestedMs === undefined) {
		return { deadlineMs: clampTimeout("codemode", undefined, maxTimeout) * 1000 };
	}
	const requestedSec = requestedMs / 1000;
	const effectiveSec = clampTimeout("codemode", requestedSec, maxTimeout);
	return {
		deadlineMs: effectiveSec * 1000,
		...(effectiveSec !== requestedSec ? { notice: formatTimeoutClampNotice(requestedSec, effectiveSec) } : {}),
	};
}

const ARGS_PREVIEW_CHARS = 200;
const ERROR_PREVIEW_CHARS = 500;

function previewArgs(args: unknown): string {
	if (args === undefined) return "";
	try {
		const json = JSON.stringify(args) ?? "";
		return json.length > ARGS_PREVIEW_CHARS ? `${json.slice(0, ARGS_PREVIEW_CHARS - 3)}...` : json;
	} catch {
		return "";
	}
}

function textOf(result: AgentToolResult<unknown>): string {
	return (result.content ?? [])
		.filter((block): block is TextContent => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function valueText(value: unknown): string {
	return typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
}

/** Lay out the script's output so the model can tell items apart. */
function formatOutput(output: readonly CodemodeOutputItem[]): (TextContent | ImageContent)[] {
	const total = output.filter(item => item.type === "text" && !item.console).length;
	const items: (TextContent | ImageContent)[] = [];
	const consoleLines: string[] = [];
	let index = 0;
	for (const item of output) {
		if (item.type === "image") {
			items.push({ type: "image", data: item.data, mimeType: item.mimeType });
		} else if (item.console) {
			consoleLines.push(item.text);
		} else {
			index++;
			items.push({ type: "text", text: total > 1 ? `==> text ${index}/${total} <==\n${item.text}` : item.text });
		}
	}
	if (consoleLines.length > 0) {
		items.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	}
	return items;
}

/** Join adjacent text items into one, each part starting on its own line. */
function joinAdjacentText(items: (TextContent | ImageContent)[]): (TextContent | ImageContent)[] {
	const joined: (TextContent | ImageContent)[] = [];
	let parts: string[] = [];
	let lastPart = "";
	const flush = () => {
		if (parts.length > 0) joined.push({ type: "text", text: parts.join("") });
		parts = [];
		lastPart = "";
	};
	for (const item of items) {
		if (item.type !== "text") {
			flush();
			joined.push(item);
			continue;
		}
		if (lastPart !== "" && !lastPart.endsWith("\n")) {
			parts.push("\n");
			lastPart = "\n";
		}
		parts.push(item.text);
		if (item.text !== "") lastPart = item.text;
	}
	flush();
	return joined;
}

function formatError(result: Extract<CodemodeResult, { ok: false }>, calls: readonly CodemodeNestedCall[]): string {
	const { error } = result;
	const head =
		error.kind === "script"
			? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`)
			: error.kind === "timeout"
				? `Script timed out: ${error.message}`
				: error.kind === "aborted"
					? `Script aborted: ${error.message}`
					: `Script sandbox failed: ${error.message}`;
	const summary =
		calls.length === 0
			? "No tool calls were made."
			: `Tool calls made before the failure (they are not undone): ${calls.map(call => `${call.name} (${call.status})`).join(", ")}`;
	return `${head}\n\n${summary}`;
}

/** The wasm: the build-embedded copy in a compiled binary, else the installed `quickjs-wasi` package file. */
function codemodeWasm(): Promise<object> {
	return loadQuickJSWasm(embeddedQuickJSWasmPath ?? undefined);
}

/** Callbacks a launcher uses to report what its VM does (mirrors pi-codemode's internal launcher contract). */
interface CodemodeVmEvents {
	message(message: unknown): void;
	failure(error: CodemodeError): void;
}

/** The host's handle on a running VM. */
interface CodemodeVmChannel {
	post(message: HostToWorkerMessage): void;
	stop(): Promise<void>;
}

/**
 * One worker thread and one QuickJS VM per execution. The self-dispatching CLI host (`omp`) is
 * re-entered with the `__omp_worker_codemode` argv selector so the compiled binary and npm bundle
 * embed the worker entry; a source checkout or SDK import loads `worker-entry.ts` directly.
 */
function codemodeLauncher(options: {
	acquireWorker?: () => () => void;
}): (data: VmStartData, events: CodemodeVmEvents) => Promise<CodemodeVmChannel> {
	return async (data, events) => {
		const wasm = await codemodeWasm();
		const interrupt = new SharedArrayBuffer(4);
		const workerData = { ...data, wasm, interrupt };
		const releaseWorker = options.acquireWorker?.();
		const host = workerHostEntry();
		let worker: Worker;
		try {
			worker = host
				? new Worker(host, { argv: [CODEMODE_WORKER_ARG], workerData })
				: new Worker(new URL("./worker-entry.ts", import.meta.url), { workerData });
		} catch (error) {
			releaseWorker?.();
			throw error;
		}
		if (releaseWorker) worker.once("exit", releaseWorker);
		worker.on("message", (message: unknown) => events.message(message));
		worker.on("error", (error: Error) => {
			events.failure({
				kind: "sandbox",
				name: error.name,
				message: error.message,
			});
		});
		worker.on("exit", (code: number) => {
			events.failure({ kind: "sandbox", message: `Worker exited with code ${code} before the script settled` });
		});
		return {
			post: message => worker.postMessage(message),
			stop: async () => {
				// Bun's terminate() cannot stop a thread spinning in wasm: set the interrupt flag the VM polls first.
				Atomics.store(new Int32Array(interrupt), 0, 1);
				void worker.terminate().catch(() => undefined);
				worker.unref();
			},
		};
	};
}

/** How long a pending-namespace call waits for its server's tools before failing. */
const CODEMODE_PENDING_WAIT_MS = 60_000;

/**
 * Race a manager's pending-connection wait against the call signal and the 60-second cap.
 * Abort settles immediately; a rejected wait propagates (callers wrap it in their own error).
 */
async function awaitPendingConnections(
	wait: Promise<void>,
	signal: AbortSignal,
): Promise<"connected" | "aborted" | "timeout"> {
	if (signal.aborted) return "aborted";
	const timeout = Promise.withResolvers<"timeout">();
	const timer = setTimeout(() => timeout.resolve("timeout"), CODEMODE_PENDING_WAIT_MS);
	const aborted = Promise.withResolvers<"aborted">();
	const onAbort = () => aborted.resolve("aborted");
	signal.addEventListener("abort", onAbort, { once: true });
	// A wait that rejects after abort/timeout must not become an unhandled rejection.
	const connected = wait.then(() => "connected" as const);
	connected.catch(() => undefined);
	try {
		return await Promise.race([connected, timeout.promise, aborted.promise]);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
	}
}

/** Bytes a token is worth when budgeting the script's output (~4 chars/token). */
const CODEMODE_CHARS_PER_TOKEN = 4;

/**
 * The tools a script may call, minus `codemode` itself. `namesOverride` and `toolLookup` are
 * explicit pre-AgentSession inputs (the SDK's construction slate and registry): once a session
 * exists, the session is the only source. Entries are filtered through
 * {@link isEvalBridgeToolCallable} so an override can never expose a bridge-refused tool.
 */
export function collectCodemodeCallables(
	session: ToolSession,
	namesOverride?: readonly string[],
	toolLookup?: (name: string) => AgentTool | undefined,
): CodemodeCallable[] {
	// The eval description's list omits eval-bound MCP tools (`mcp.evalNamespaces` exclusive, or
	// servers above `mcp.namespaceThreshold` with `eval` selected) because their namespaces
	// advertise them. Codemode has no eval prelude carrying those namespaces, so it must see the
	// tools themselves: the full bridge set, which `getEvalBridgeToolNames` reports.
	const names = namesOverride ?? session.getEvalBridgeToolNames?.() ?? session.getAdvertisedEvalToolNames?.() ?? [];
	const callables: CodemodeCallable[] = [];
	for (const name of names) {
		if (name === CODEMODE_TOOL_NAME) continue;
		const tool =
			toolLookup !== undefined
				? toolLookup(name)
				: (session.getToolForEvalBridge?.(name) ?? session.getToolByName?.(name));
		if (!tool || !isEvalBridgeToolCallable(tool)) continue;
		callables.push({ tool, description: tool.description });
	}
	return callables;
}

/**
 * Raw names of connecting MCP servers with no already-registered callable for their route.
 * Servers already in the catalog keep their normal route, so a reconnecting server's existing
 * tools are never advertised as pending beside them.
 */
function connectingServerNames(session: ToolSession, callables: readonly CodemodeCallable[]): string[] {
	const manager = session.mcpManager;
	if (!manager) return [];
	const registered = new Set<string>();
	for (const { tool } of callables) {
		const route = mcpToolRoute(tool);
		if (route) registered.add(route.server);
	}
	const names: string[] = [];
	for (const server of manager.listServers()) {
		if (server.status !== "connecting") continue;
		if (registered.has(server.name)) continue;
		names.push(server.name);
	}
	return names;
}

/**
 * One live execution/prompt catalog snapshot for a session: its callables, catalog, section,
 * declarations, aliases, and pending namespaces — built once, in a single planner pass.
 */
export function buildCodemodeSnapshot(
	session: ToolSession,
	namesOverride?: readonly string[],
	toolLookup?: (name: string) => AgentTool | undefined,
): CodemodeCatalogSnapshot {
	const callables = collectCodemodeCallables(session, namesOverride, toolLookup);
	return buildCodemodeCatalog(
		callables,
		resolveCodemodeNamespaceThreshold(session),
		connectingServerNames(session, callables),
	);
}

/** How many MCP tools a server needs before `codemode` groups it into a namespace (`mcp.namespaceThreshold`). */
export function resolveCodemodeNamespaceThreshold(session: ToolSession | undefined): number {
	if (!session) return 0;
	const value = cfgMcpNamespaceThreshold.get(session.settings);
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Sum the usage of nested `task` calls into one object for session stats. */
function combineCallUsages(calls: readonly CodemodeNestedCall[]): Record<string, unknown> | undefined {
	let total: Record<string, unknown> | undefined;
	for (const call of calls) {
		if (!isRecord(call.usage)) continue;
		const usage = call.usage;
		if (!total) {
			total = { ...usage, cost: isRecord(usage.cost) ? { ...usage.cost } : usage.cost };
			continue;
		}
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) {
			const value = usage[key];
			if (typeof value === "number")
				total[key] = (typeof total[key] === "number" ? (total[key] as number) : 0) + value;
		}
		const totalCost = isRecord(total.cost) ? total.cost : undefined;
		const callCost = isRecord(usage.cost) ? usage.cost : undefined;
		if (totalCost && callCost) {
			for (const key of Object.keys(callCost)) {
				const value = callCost[key];
				if (typeof value === "number") {
					totalCost[key] = (typeof totalCost[key] === "number" ? (totalCost[key] as number) : 0) + value;
				}
			}
		}
	}
	return total;
}

/** Options for one script execution. */
export interface ExecuteCodemodeOptions {
	toolCallId: string;
	code: string;
	session: ToolSession;
	signal?: AbortSignal;
	onUpdate?: AgentToolUpdateCallback<CodemodeToolDetails>;
}

/**
 * Run one script in a fresh worker + QuickJS VM.
 *
 * The wrapper owns the session lifecycle: it refuses work during disposal, creates a
 * session-owned AbortController combined with the caller's signal, and registers the execution
 * with the session so disposal awaits and aborts it (the same contract eval uses). The inner
 * function receives the combined signal, so disposal aborts worker admission, pending MCP waits,
 * nested calls, and the sandbox itself.
 */
export async function executeCodemode(options: ExecuteCodemodeOptions): Promise<AgentToolResult<CodemodeToolDetails>> {
	const { session, signal } = options;
	session.assertEvalExecutionAllowed?.();
	const sessionAbortController = new AbortController();
	const combinedSignal =
		signal !== undefined ? AbortSignal.any([signal, sessionAbortController.signal]) : sessionAbortController.signal;
	const nested = codemodeSlotContext.getStore() === true;
	const execution = codemodeSlotContext.run(true, () =>
		executeCodemodeInner({ ...options, signal: combinedSignal }, nested),
	);
	return await (session.trackEvalExecution?.(execution, sessionAbortController) ?? execution);
}

/** Inner execution: runs under the combined signal the wrapper built. */
async function executeCodemodeInner(
	options: ExecuteCodemodeOptions,
	nested = false,
): Promise<AgentToolResult<CodemodeToolDetails>> {
	const { toolCallId, session, signal, onUpdate } = options;
	const startedAt = performance.now();
	let parsed: { code: string; options: { timeoutMs?: number; maxOutputTokens?: number } };
	try {
		parsed = parseCodemodeSource(options.code);
	} catch (error) {
		return {
			content: [
				{
					type: "text",
					text: `Script failed\nScript error:\n${error instanceof Error ? error.message : String(error)}`,
				},
			],
			details: { calls: [], failureKind: "script" },
			isError: true,
		};
	}
	const { code, options: sourceOptions } = parsed;
	const calls: CodemodeNestedCall[] = [];
	const publish = () => onUpdate?.({ content: [], details: { calls: calls.map(call => ({ ...call })) } });
	publish();

	// One live snapshot per script: the callables, catalog, declarations, aliases, and pending
	// namespaces all come from the same planner pass. Late-enabled tools stay callable because the
	// snapshot is rebuilt per execution (pending calls still re-read newly arrived tools).
	const snapshot = buildCodemodeSnapshot(session);
	const { callables, catalog, declarations, aliases, pendingNamespaces } = snapshot;
	const maxToolCalls = resolveCodemodeMaxToolCalls(session);
	const pendingByName = new Map(pendingNamespaces.map(entry => [entry.name, entry]));
	const pendingToolNames = pendingNamespaces.map(entry => entry.name);

	const { deadlineMs: deadline, notice } = resolveCodemodeDeadline(session, sourceOptions.timeoutMs);
	const waitStartedAt = performance.now();
	const maxWorkers = maxCodemodeWorkers(session);
	const admission = await reserveCodemodeWorker(
		signal,
		Math.min(deadline, CODEMODE_WORKER_WAIT_MS),
		maxWorkers,
		nested,
	);
	const waitedMs = performance.now() - waitStartedAt;
	if (admission !== "reserved") {
		const waited = ((performance.now() - startedAt) / 1000).toFixed(1);
		const reason = signal?.reason;
		const error =
			admission === "aborted"
				? `Script aborted: ${reason instanceof Error ? reason.message : "Execution aborted"}`
				: deadline <= CODEMODE_WORKER_WAIT_MS
					? `Script timed out: Execution timed out after ${deadline} ms while waiting for a free codemode worker`
					: `No codemode worker became free within ${CODEMODE_WORKER_WAIT_MS / 1000} seconds. All ${maxWorkers} workers are held by other scripts. Retry after they finish.`;
		return {
			content: [
				{ type: "text", text: `Script failed\nWall time ${waited} seconds\nOutput:\n` },
				...(notice ? [{ type: "text" as const, text: notice }] : []),
				{ type: "text", text: `Script error:\n${error}\n\nThe script did not start.` },
			],
			details: {
				calls: [],
				failureKind:
					admission === "aborted" ? "aborted" : deadline <= CODEMODE_WORKER_WAIT_MS ? "timeout" : "sandbox",
				...(notice ? { notice } : {}),
				maxToolCalls,
			},
			isError: true,
		};
	}
	let reserved = true;
	const budgetMs = Math.max(1, Math.round(deadline - waitedMs));
	const deadlineController = new CodemodeDeadlineController(budgetMs);

	/** Record, budget-check, run, and map one nested call; `toolName` is what the script called. */
	const runNestedCall = async (
		toolName: string,
		args: unknown,
		callSignal: AbortSignal,
		resolveToolName: () => Promise<string>,
	): Promise<unknown> => {
		const record: CodemodeNestedCall = {
			id: `${toolCallId}/${calls.length + 1}`,
			name: toolName,
			args: previewArgs(args),
			status: "running",
		};
		calls.push(record);
		publish();
		const rowStartedAt = performance.now();
		if (maxToolCalls > 0 && calls.length > maxToolCalls) {
			// Budget exhausted: fail this call inside the script without running the tool. A script
			// can catch it, but no further tool runs until the script ends.
			const message = `Tool call budget exceeded: this script may make at most ${maxToolCalls} nested tool calls (tools.codemodeMaxToolCalls). ${calls.length - 1} already ran.`;
			record.durationMs = 0;
			record.status = "error";
			record.error = message;
			publish();
			throw new Error(message);
		}
		try {
			const resolvedName = await resolveToolName();
			record.name = resolvedName;
			const value = await callSessionTool(resolvedName, args, {
				session,
				parentToolCallId: toolCallId,
				signal: callSignal,
				cellTimeoutMs: Number.isFinite(deadline) ? deadline : undefined,
				emitStatus: event => {
					if (event.op === EVAL_TIMEOUT_PAUSE_OP) deadlineController.pause();
					else if (event.op === EVAL_TIMEOUT_RESUME_OP) deadlineController.resume();
				},
			});
			record.durationMs = performance.now() - rowStartedAt;
			const valueRecord: Record<string, unknown> | undefined = isRecord(value) ? value : undefined;
			const details = valueRecord && isRecord(valueRecord.details) ? valueRecord.details : undefined;
			// Record salvaged task usage even on a failed task: the subagent's tokens were spent
			// regardless, and TaskTool attaches `details.usage` to error results.
			if (resolvedName === "task" && details && details.usage !== undefined) record.usage = details.usage;
			const text =
				typeof value === "string"
					? value
					: valueRecord && typeof valueRecord.text === "string"
						? valueRecord.text
						: textOf(value as never);
			const rawStructured = details?.structuredContent;
			// MCP servers may report `structuredContent: null` alongside text; null is then not a
			// programmatic value and must not discard the text.
			const structured =
				rawStructured !== undefined && !(rawStructured === null && text !== "") ? rawStructured : undefined;
			if (valueRecord && valueRecord.isError === true) {
				const message = String(valueRecord.text ?? `Tool "${resolvedName}" failed`);
				record.status = "error";
				record.error =
					message.length > ERROR_PREVIEW_CHARS ? `${message.slice(0, ERROR_PREVIEW_CHARS - 3)}...` : message;
				publish();
				// A tool with a programmatic result (e.g. bash's exit_code/timed_out) resolves
				// with that value even on an error result, matching pi-codemode's contract.
				if (structured !== undefined) return structured;
				throw new Error(message);
			}
			// Prewalk arming happens inside `runSessionTool` (eval tool-bridge), shared with eval `tool.*`.
			record.status = "ok";
			publish();
			// What a nested call resolves to: the tool's own programmatic result
			// (`details.structuredContent`, set by built-ins, MCP, or any extension tool), else
			// the result's text.
			return structured !== undefined ? structured : text;
		} catch (error) {
			record.durationMs = performance.now() - rowStartedAt;
			record.status = callSignal.aborted ? "cancelled" : "error";
			const message = error instanceof Error ? error.message : String(error);
			record.error =
				message.length > ERROR_PREVIEW_CHARS ? `${message.slice(0, ERROR_PREVIEW_CHARS - 3)}...` : message;
			publish();
			throw error;
		}
	};

	const sandboxTools: CodemodeTool[] = [
		...callables.map(({ tool }) => ({
			name: tool.name,
			description: declarations.get(tool.name),
			execute: (args: unknown, { signal: callSignal }: { signal: AbortSignal }) =>
				runNestedCall(tool.name, args, callSignal, async () => tool.name),
		})),
		// `<namespace>__<method>` aliases: the sandbox resolves `tools.<namespace>.<method>` to the
		// `__`-joined name, which is not the registry name for MCP tools (`mcp__<server>_<tool>`).
		...[...aliases].map(([alias, targetName]) => ({
			name: alias,
			description: declarations.get(targetName),
			execute: (args: unknown, { signal: callSignal }: { signal: AbortSignal }) =>
				runNestedCall(alias, args, callSignal, async () => targetName),
		})),
	];

	/** Wait until a connecting server's tools are registered (bounded, abortable), then find the named tool. */
	const resolvePendingTool = async (requestedName: string, callSignal: AbortSignal): Promise<string> => {
		const namespace = pendingNamespaceOf(requestedName, pendingToolNames);
		const entry = namespace === undefined ? undefined : pendingByName.get(namespace);
		if (!entry) throw new Error(`Tool "${requestedName}" is not available`);
		const manager = session.mcpManager;
		if (!manager) throw new Error(`Tool "${requestedName}" is not available: MCP is disabled in this session`);
		try {
			const outcome = await awaitPendingConnections(manager.waitForPendingConnections(), callSignal);
			if (outcome === "aborted") throw new Error(`Tool "${requestedName}" was cancelled`);
			if (outcome === "timeout") {
				throw new Error(
					`Tool "${requestedName}" is not available: ${entry.name} is still connecting after ${CODEMODE_PENDING_WAIT_MS / 1000} seconds`,
				);
			}
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("Tool ")) throw error;
			throw new Error(
				`Tool "${requestedName}" is not available: ${entry.name} failed to connect: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		// A pending record can group several raw server names that sanitize to one base; any of
		// them arriving satisfies the route.
		const servers = new Set(entry.servers);
		const arrived = collectCodemodeCallables(session).filter(({ tool }) => {
			const route = mcpToolRoute(tool);
			return route !== undefined && servers.has(route.server);
		});
		const match = findToolNamed(
			arrived.map(({ tool }) => tool),
			requestedName,
		);
		if (match) return match.name;
		// The script may have written the tool's bare name under the namespace (`tools.github.list_pulls`).
		const bare = requestedName.startsWith(`${entry.name}__`)
			? requestedName.slice(entry.name.length + 2)
			: requestedName;
		const byBare = arrived.find(({ tool }) => {
			const route = mcpToolRoute(tool);
			return (
				route !== undefined && comparableName(tool.name) === comparableName(createMCPToolName(route.server, bare))
			);
		});
		if (byBare) return byBare.tool.name;
		const listed = arrived.map(({ tool }) => tool.name);
		throw new Error(
			listed.length === 0
				? `Tool "${requestedName}" is not available: ${entry.name} connected but exposes no tools`
				: `Tool "${requestedName}" is not available: ${entry.name} has no such tool. Its tools: ${listed.slice(0, 10).join(", ")}${listed.length > 10 ? ", ..." : ""}`,
		);
	};

	const discoveryGlobals: CodemodeTool[] = DISCOVERY_GLOBALS.map(name => ({
		name,
		spread: true,
		signature:
			name === "api"
				? "(...namesOrQueries: unknown[]): string"
				: name === "searchTools"
					? "(query: string, options?: { limit?: number; namespace?: string }): unknown"
					: name === "describeTool"
						? "(name: string): string | undefined"
						: "(name: string): unknown",
		execute: async (args, { signal: callSignal }) => {
			const list = Array.isArray(args) ? args : [args];
			// A lookup that names a connecting namespace waits for it, a minute at most.
			const pendingNamed = namedNamespaces(catalog, name, list)
				.filter(namespace => pendingByName.has(namespace.name))
				.map(namespace => namespace.name);
			if (pendingNamed.length > 0 && session.mcpManager) {
				// The lookup waits for the connecting server too: abort rejects at once, and the
				// 60-second cap produces the same "still connecting" error a pending call gives.
				const outcome = await awaitPendingConnections(
					session.mcpManager.waitForPendingConnections().catch(() => undefined),
					callSignal,
				);
				if (outcome === "aborted") throw new Error("Discovery lookup was cancelled");
				if (outcome === "timeout") {
					throw new Error(
						`Discovery lookup is not available: ${pendingNamed.join(", ")} still connecting after ${CODEMODE_PENDING_WAIT_MS / 1000} seconds`,
					);
				}
			}
			return discover(catalog, name, list);
		},
	}));

	let sandbox: CodemodeSandboxBase | undefined;
	let result: CodemodeResult;
	const store = readCodemodeStore(session.sessionManager?.getBranch?.() ?? []);
	const executionSignal = signal ? AbortSignal.any([signal, deadlineController.signal]) : deadlineController.signal;
	try {
		sandbox = new CodemodeSandboxBase(
			{
				tools: sandboxTools,
				globals: discoveryGlobals,
				timeoutMs: Number.POSITIVE_INFINITY,
				memoryLimitBytes: CODEMODE_MEMORY_LIMIT_BYTES,
			},
			codemodeLauncher({
				acquireWorker: () => {
					if (!reserved) throw new Error("The script already settled");
					reserved = false;
					return releaseCodemodeWorker;
				},
			}),
		);
		result = await sandbox.execute(code, {
			signal: executionSignal,
			store,
			...(pendingToolNames.length > 0
				? {
						pendingNamespaces: pendingToolNames,
						executePending: (name, args, { signal: callSignal }) =>
							runNestedCall(name, args, callSignal, () => resolvePendingTool(name, callSignal)),
					}
				: {}),
		});
		if (!result.ok && deadlineController.fired && result.error.kind === "aborted") {
			result = {
				...result,
				error: { kind: "timeout", message: `Execution timed out after ${budgetMs} ms` },
			};
		}
	} finally {
		deadlineController.dispose();
		await sandbox?.close();
		if (reserved) {
			reserved = false;
			releaseCodemodeWorker();
		}
	}
	for (const call of calls) {
		if (call.status === "running") call.status = "cancelled";
	}

	const scriptOutput = [...result.output];
	if (result.ok) {
		const { set, delete: deleted } = result.storeWrites;
		if (Object.keys(set).length > 0 || deleted.length > 0) {
			session.sessionManager?.appendCustomEntry?.(CODEMODE_STORE_ENTRY_TYPE, { set, delete: deleted });
		}
		if (result.value !== undefined) scriptOutput.push({ type: "text", text: valueText(result.value) });
	}
	const items = formatOutput(scriptOutput);
	if (!result.ok) items.push({ type: "text", text: `Script error:\n${formatError(result, calls)}` });
	let output = joinAdjacentText(items);
	// `// @options: {"max_output_tokens": N}` bounds the script's own output (not nested tool
	// results, which the tools' own spill paths already bound). Chars ≈ tokens ÷ 4. Over budget:
	// keep head and tail, save the full text as a session artifact when one is available, and
	// point at it with the same `local://N.log` spill the outer tool wrapper uses.
	// `max_output_tokens: 0` means unlimited (consistent with `tools.codemodeMaxToolCalls: 0`);
	// omitted uses the 10,000-token default. `parseCodemodeSource` already rejects negative and
	// non-integer values, so only a valid non-negative integer or undefined arrives here.
	const requestedTokens = sourceOptions.maxOutputTokens;
	const maxOutputTokens =
		requestedTokens === undefined
			? CODEMODE_DEFAULT_MAX_OUTPUT_TOKENS
			: requestedTokens === 0
				? Number.POSITIVE_INFINITY
				: Math.floor(requestedTokens);
	let outputTruncated: { maxOutputTokens: number } | undefined;
	let outputMetaTruncation: OutputMeta | undefined;
	const outputText = output.map(block => (block.type === "text" ? block.text : "")).join("\n");
	const outputBudget = maxOutputTokens * CODEMODE_CHARS_PER_TOKEN;
	if (Number.isFinite(outputBudget) && Buffer.byteLength(outputText, "utf-8") > outputBudget) {
		// Only `maxLines` is raised so the token budget, not the default 3,000-line cap, controls
		// this path; `maxHeadLines` keeps its default half-of-maxLines so head and tail both survive.
		const truncated = truncateMiddle(outputText, {
			maxBytes: outputBudget,
			maxHeadBytes: Math.floor(outputBudget / 2),
			maxLines: Number.MAX_SAFE_INTEGER,
		});
		// The session's one artifact writer: no manual allocation or write. The truncation meta
		// records the artifact so the outer wrapper's `spillLargeResultToArtifact` skips a second
		// spill of the same text.
		const artifactId = await saveOutputArtifact(session, outputText);
		outputMetaTruncation = outputMeta()
			.truncation(truncated, {
				direction: "middle",
				maxBytes: outputBudget,
				...(artifactId !== undefined ? { artifactId } : {}),
			})
			.get();
		// Preserve non-text blocks (script images): replace every text block with one elided
		// view at the first text position, dropping the other text blocks so content is not
		// duplicated. The standard OutputMeta notice is the single notice source; the wrapper
		// recognizes it already present and does not append it again.
		const textIndex = output.findIndex(block => block.type === "text");
		const elidedBlock: TextContent = {
			type: "text",
			text: `${truncated.content}${formatOutputNotice(outputMetaTruncation)}`,
		};
		const elidedOutput: (TextContent | ImageContent)[] = [];
		if (textIndex < 0) {
			elidedOutput.push(elidedBlock, ...output);
		} else {
			for (const [index, block] of output.entries()) {
				if (block.type === "text") {
					if (index === textIndex) elidedOutput.push(elidedBlock);
				} else {
					elidedOutput.push(block);
				}
			}
		}
		output = elidedOutput;
		outputTruncated = { maxOutputTokens };
	}
	const wallTime = ((performance.now() - startedAt) / 1000).toFixed(1);
	const header = `${result.ok ? "Script completed" : "Script failed"}\nWall time ${wallTime} seconds\nOutput:\n`;
	const taskUsage = combineCallUsages(calls);
	return {
		content: [
			{ type: "text", text: header },
			...(notice ? [{ type: "text" as const, text: notice }] : []),
			...output,
		],
		details: {
			calls: calls.map(call => ({ ...call })),
			...(taskUsage ? { usage: taskUsage } : {}),
			...(notice ? { notice } : {}),
			maxToolCalls,
			...(outputTruncated ? { outputTruncated } : {}),
			...(outputMetaTruncation ? { meta: outputMetaTruncation } : {}),
			...(result.ok ? {} : { failureKind: result.error.kind }),
		},
		...(result.ok ? {} : { isError: true }),
	};
}
