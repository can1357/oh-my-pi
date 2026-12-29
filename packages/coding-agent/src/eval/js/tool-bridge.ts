import {
	type AgentTool,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	validateAgentToolArguments,
} from "@oh-my-pi/pi-agent-core";
import { type ImageContent, type ToolCall, toolWireSchema } from "@oh-my-pi/pi-ai";
import { formatDuration, isRecord } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import type { ToolSession } from "../../tools";
import { committedTodoPhases } from "../../tools/todo";
import { parseMCPProgress } from "../../tools/mcp-progress";
import { ToolAbortError, ToolError } from "../../tools/tool-errors";
import { schemaDeclaresIntentField } from "../../utils/tool-schema";
import { type EvalPreludeCallInfo, findEnabledEvalPrelude, invokeEvalPrelude } from "../preludes";
import { EVAL_AGENT_BRIDGE_NAME, type EvalAgentHandleResult, runEvalAgent } from "../agent-bridge";
import { EVAL_BUDGET_BRIDGE_NAME, type EvalBudgetResult, runEvalBudget } from "../budget-bridge";
import { withBridgeTimeoutPause } from "../bridge-timeout";
import { EVAL_COMPLETION_BRIDGE_NAME, type EvalCompletionHandleResult, runEvalCompletion } from "../completion-bridge";
import {
	EVAL_JUDGMENT_BATCH_BRIDGE_NAME,
	type EvalJudgmentBatchResult,
	runEvalJudgmentBatch,
} from "../judgment-batch-bridge";
import { EVAL_JUDGMENT_BRIDGE_NAME, type EvalJudgmentResult, runEvalJudgment } from "../judgment-bridge";
import { EVAL_SHELL_BRIDGE_NAME, type EvalShellResult, runEvalShell } from "../shell-bridge";
import {
	EVAL_CANCEL_BRIDGE_NAME,
	EVAL_STATUS_BRIDGE_NAME,
	EVAL_WAIT_BRIDGE_NAME,
	type EvalHandleSnapshot,
	runEvalCancel,
	runEvalStatus,
	runEvalWait,
} from "../handle-bridge";
import { isEvalBridgeToolCallable, withEvalBridgeToolCall } from "../tool-bridge-policy";
import { EVAL_WORKPOOL_BRIDGE_NAME, type EvalWorkpoolResult, runEvalWorkpool } from "../workpool-bridge";
import { EVAL_WRITE_BRIDGE_NAME, runEvalWrite } from "../write-bridge";
import type { CellTouchLog } from "../touch-log";
import {
	EVAL_MCP_BRIDGE_NAME,
	isEvalNamespaceTool,
	type MCPNamespaceValue,
	mcpNamespaceValue,
	parseMCPNamespaceCall,
} from "../../mcp/eval-namespaces";
import type { JsStatusEvent } from "./shared/types";
import type { FileChange } from "../../tools/file-changes";

export type { JsStatusEvent } from "./shared/types";

export interface ToolBridgeOptions {
	session: ToolSession;
	parentToolCallId?: string;
	signal?: AbortSignal;
	/** The cell's `timeout` in ms, the budget of a prelude call that sets none (`EvalPreludeContext.cellTimeoutMs`). */
	cellTimeoutMs?: number;
	emitStatus?: (event: JsStatusEvent) => void;
	/** Appends to the cell's output while a bridged call runs ({@link EvalPreludeContext.print}). */
	onText?: (chunk: string) => void;
	/** Each file the `sh()` and `write()` helpers change, for the eval card (`details.changes`). */
	onFileChange?: (change: FileChange) => void;
	/** Host-only preview channel shared by JS and Python prelude calls. */
	onMedia?: (path: string) => void;
	/** Share one directory policy across bridged writes and mid-cell journal reads. */
	touchLog?: CellTouchLog;
}

type ToolValue =
	| string
	| EvalBudgetResult
	| EvalShellResult
	| EvalAgentHandleResult
	| EvalCompletionHandleResult
	| EvalJudgmentResult
	| EvalJudgmentBatchResult
	| EvalHandleSnapshot
	| EvalWorkpoolResult
	| MCPNamespaceValue
	| { items: EvalHandleSnapshot[] }
	| { cancelled: boolean }
	| {
			text: string;
			details?: unknown;
			images?: Omit<ImageContent, "type">[];
			isError?: boolean;
	  };
function toolResultHasError(result: AgentToolResult): boolean {
	if (isRecord(result) && result.isError === true) return true;
	return isRecord(result.details) && result.details.isError === true;
}

function getTool(session: ToolSession, name: string): AgentTool {
	const tool = session.getToolForEvalBridge ? session.getToolForEvalBridge(name) : session.getToolByName?.(name);
	if (tool) return tool;
	// A registry hit means the tool exists, but the session does not expose it here.
	if (session.getToolForEvalBridge && session.getToolByName?.(name)) {
		throw new ToolError(`Tool is registered but not available in this session: ${name}`);
	}
	throw new ToolError(`Unknown tool from js runtime: ${name}`);
}

function parsePreludeRequest(args: unknown): { name: string; parameters: unknown } {
	if (!isRecord(args)) throw new ToolError("Invalid eval prelude bridge request");
	const name = args.name;
	if (typeof name !== "string" || name.length === 0) {
		throw new ToolError("Invalid eval prelude bridge name");
	}
	return { name, parameters: args.parameters };
}

/** Builds the status event recorded for one bridged host call; `undefined` records nothing. */
type StatusSummarizer = (
	name: string,
	args: unknown,
	result: AgentToolResult,
	text: string,
	hasError: boolean,
) => JsStatusEvent | undefined;

const summarizeToolResult: StatusSummarizer = (name, args, result, text, hasError) => {
	const record = isRecord(args) ? args : {};
	const details = isRecord(result.details) ? result.details : {};
	const withError = (event: JsStatusEvent): JsStatusEvent =>
		hasError ? { ...event, hasError: true, error: text.slice(0, 500) } : event;

	switch (name) {
		case "read":
			return withError({ op: "read", path: record.path, chars: text.length, preview: text.slice(0, 500) });
		case "write":
			return withError({
				op: "write",
				path: record.path,
				chars: typeof record.content === "string" ? record.content.length : 0,
			});
		case "grep":
			return withError({
				op: "grep",
				pattern: record.pattern,
				path: record.path,
				count: details.matchCount ?? undefined,
			});
		case "glob":
			return withError({
				op: "glob",
				pattern: record.pattern,
				count: details.fileCount ?? undefined,
				matches: Array.isArray(details.files) ? details.files.slice(0, 20) : undefined,
			});
		case "bash": {
			let backgroundJobIds: string[] | undefined;
			if (Array.isArray(details.backgroundJobs)) {
				for (const job of details.backgroundJobs) {
					if (isRecord(job) && typeof job.id === "string") (backgroundJobIds ??= []).push(job.id);
				}
			}
			const job = details.async;
			if (isRecord(job) && job.type === "bash" && job.state === "running" && typeof job.jobId === "string") {
				(backgroundJobIds ??= []).push(job.jobId);
			}
			return withError({
				op: "run",
				cmd: record.command,
				code: typeof details.exitCode === "number" ? details.exitCode : undefined,
				output: text.slice(0, 500),
				...(backgroundJobIds && { backgroundJobIds }),
			});
		}
		case "todo":
			return withError({ op: "todo", chars: text.length, committed: committedTodoPhases(result) !== undefined });
		default:
			return withError({ op: name, chars: text.length });
	}
};

/**
 * Prelude calls (browser, computer) describe themselves: a bare op name with a
 * byte count is noise, so a prelude without a `status` hook records nothing on
 * success. Failures always surface.
 */
function summarizePreludeResult(session: ToolSession): StatusSummarizer {
	return (name, args, result, text, hasError) => {
		if (hasError) {
			const details = isRecord(result.details) ? result.details : {};
			const error = isRecord(details.error) ? details.error : {};
			return { op: name, error: (typeof error.message === "string" ? error.message : text).slice(0, 500) };
		}
		const detail = findEnabledEvalPrelude(session, name)?.status?.(args, result);
		return detail === undefined ? undefined : { op: name, detail };
	};
}

export function bridgeValueFromToolResult(
	name: string,
	args: unknown,
	result: AgentToolResult,
	emitStatus?: (event: JsStatusEvent) => void,
	summarize: StatusSummarizer = summarizeToolResult,
): ToolValue {
	const textBlocks = result.content.filter(
		(content): content is { type: "text"; text: string } =>
			content.type === "text" && typeof content.text === "string",
	);
	const imageBlocks = result.content.filter(
		(content): content is ImageContent =>
			content.type === "image" && typeof content.mimeType === "string" && typeof content.data === "string",
	);
	const text = textBlocks.map(block => block.text).join("");
	const hasError = toolResultHasError(result);
	if (emitStatus) {
		const event = summarize(name, args, result, text, hasError);
		if (event) emitStatus(event);
	}
	if (result.details === undefined && imageBlocks.length === 0 && !hasError) return text;
	const value: Exclude<ToolValue, string> = { text, details: result.details };
	if (imageBlocks.length > 0) {
		value.images = imageBlocks.map(({ type: _type, ...image }) => image);
	}
	if (hasError) value.isError = true;
	return value;
}

/**
 * What the cell called through bridge call `name` with `args`, as a stopped cell's notice names it: a prelude call
 * as its prelude names it (`tab.run() on tab "main"`), a helper such as `agent()`, or a session tool.
 */
export function describeBridgeCall(
	session: ToolSession,
	name: string,
	args: unknown,
	cellTimeoutMs: number | undefined,
): string {
	if (name === "__prelude__") {
		if (!isRecord(args) || typeof args.name !== "string") return "a prelude call";
		return describePreludeCall(session, args.name, args.parameters, cellTimeoutMs).call;
	}
	const helper = /^__(\w+)__$/.exec(name);
	return helper ? `${helper[1]}()` : `tool.${name}()`;
}

function describePreludeCall(
	session: ToolSession,
	name: string,
	parameters: unknown,
	cellTimeoutMs: number | undefined,
): EvalPreludeCallInfo {
	const action = isRecord(parameters) && typeof parameters.action === "string" ? `.${parameters.action}` : "";
	return (
		findEnabledEvalPrelude(session, name)?.describeCall?.(parameters, cellTimeoutMs) ?? { call: `${name}${action}()` }
	);
}

/**
 * Run prelude call `run`, giving up on it once it outlives its own budget plus cleanup: its signal aborts and it
 * fails with a named, catchable error while the cell's runtime keeps going. A call can stall past every deadline of
 * its own (a host wait nobody answers, a teardown that never ends), and the cell's watchdog is paused meanwhile, so
 * without this bound only an interrupt would end the cell.
 */
async function withinCallBudget<T>(
	info: EvalPreludeCallInfo,
	signal: AbortSignal | undefined,
	run: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
	const { budgetMs } = info;
	if (budgetMs === undefined) return await run(signal);
	const cleanupMs = info.cleanupMs ?? 0;
	const stall = new AbortController();
	const stalled = Promise.withResolvers<never>();
	// A plain timer, not `AbortSignal.timeout`, which can wedge under the Bun test runner when raced (tab-supervisor).
	const timer = setTimeout(() => {
		// Budgets are mostly whole seconds: `30s`, not `30.0s`.
		const span = (ms: number) => (ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000}s` : formatDuration(ms));
		const within =
			cleanupMs > 0
				? `within its ${span(budgetMs)} budget plus ${span(cleanupMs)} for cleanup`
				: `within its ${span(budgetMs)} budget`;
		const error = new ToolError(`${info.call} got no answer ${within}, so omp stopped waiting and cancelled it`);
		stall.abort(error);
		stalled.reject(error);
	}, budgetMs + cleanupMs);
	const call = run(signal ? AbortSignal.any([signal, stall.signal]) : stall.signal);
	try {
		return await Promise.race([call, stalled.promise]);
	} finally {
		clearTimeout(timer);
		// The call may settle after the stall error won the race.
		void call.catch(() => undefined);
	}
}

export function callSessionTool(name: string, args: unknown, options: ToolBridgeOptions): Promise<ToolValue> {
	return withEvalBridgeToolCall(options.session.toolCommands, () => dispatchSessionTool(name, args, options));
}

async function dispatchSessionTool(name: string, args: unknown, options: ToolBridgeOptions): Promise<ToolValue> {
	if (name === "__prelude__") {
		const request = parsePreludeRequest(args);
		const toolCallId = `prelude-${request.name}-${crypto.randomUUID()}`;
		const info = describePreludeCall(options.session, request.name, request.parameters, options.cellTimeoutMs);
		try {
			// Browser/computer operations own their deadlines. Charging their host
			// wait to Eval as well can kill its kernel during a first-use browser
			// install or an explicitly longer navigation. Caller abort still flows
			// through; only the runtime-work watchdog is paused.
			const result = await withBridgeTimeoutPause(options.emitStatus, () =>
				withinCallBudget(info, options.signal, signal =>
					invokeEvalPrelude(request.name, request.parameters, {
						session: options.session,
						toolCallId,
						parentToolCallId: options.parentToolCallId,
						signal,
						cellTimeoutMs: options.cellTimeoutMs,
						context: options.session.getToolContext?.(),
						syncFileChanges: options.touchLog?.sync,
						onMedia: options.onMedia,
						print: options.onText,
					}),
				),
			);
			return bridgeValueFromToolResult(
				request.name,
				request.parameters,
				result,
				options.emitStatus,
				summarizePreludeResult(options.session),
			);
		} catch (error) {
			options.emitStatus?.({
				op: request.name,
				error: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}
	}
	if (name === EVAL_COMPLETION_BRIDGE_NAME) {
		return await runEvalCompletion(args, options);
	}
	if (name === EVAL_JUDGMENT_BRIDGE_NAME) {
		return await runEvalJudgment(args, options);
	}
	if (name === EVAL_JUDGMENT_BATCH_BRIDGE_NAME) {
		return await runEvalJudgmentBatch(args, options);
	}
	if (name === EVAL_AGENT_BRIDGE_NAME) {
		return await runEvalAgent(args, options);
	}
	if (name === EVAL_BUDGET_BRIDGE_NAME) {
		return await runEvalBudget(args, options);
	}
	if (name === EVAL_SHELL_BRIDGE_NAME) {
		return await runEvalShell(args, options);
	}
	if (name === EVAL_WRITE_BRIDGE_NAME) {
		return await runEvalWrite(args, options);
	}
	if (name === EVAL_WAIT_BRIDGE_NAME) {
		return await runEvalWait(args, options);
	}
	if (name === EVAL_STATUS_BRIDGE_NAME) {
		return runEvalStatus(args, options);
	}
	if (name === EVAL_CANCEL_BRIDGE_NAME) {
		return runEvalCancel(args, options);
	}
	if (name === EVAL_WORKPOOL_BRIDGE_NAME) {
		return await runEvalWorkpool(args, options);
	}
	if (name === EVAL_MCP_BRIDGE_NAME) {
		return await runEvalMcpCall(args, options);
	}
	const call = await runSessionTool(resolveSessionTool(options, name, args), args, options);
	return bridgeValueFromToolResult(call.name, call.args, call.result, options.emitStatus);
}

/** An MCP eval namespace method (`github.search(…)`): the tool's own call, mapped by `mcpNamespaceValue`. */
async function runEvalMcpCall(args: unknown, options: ToolBridgeOptions): Promise<MCPNamespaceValue> {
	const request = parseMCPNamespaceCall(args);
	const tool = resolveSessionTool(options, request.tool, request.args);
	if (!isEvalNamespaceTool(tool)) {
		const message = `${request.label} is not an MCP namespace method`;
		recordRefusedCall(options, request.tool, request.args, message, false);
		throw new ToolError(message);
	}
	const { result } = await runSessionTool(tool, request.args, options);
	try {
		const value = await mcpNamespaceValue(request.label, result, options.session.localProtocolOptions ?? {});
		options.emitStatus?.({ op: request.label });
		return value;
	} catch (error) {
		options.emitStatus?.({ op: request.label, error: error instanceof Error ? error.message : String(error) });
		throw error;
	}
}

/**
 * Counts a call a cell made through the bridge in the session's tool-call loop guard, as the model's own call would
 * count. The guard reads the JSON a model sends, so the script's values go in as that JSON.
 */
export function recordCellToolCall(
	options: ToolBridgeOptions,
	id: string,
	name: string,
	args: unknown,
	result: AgentToolResult | undefined,
	unresolved = false,
): void {
	options.session.recordCellToolCall?.(
		{ type: "toolCall", id, name, arguments: wireArguments(args) },
		result,
		options.parentToolCallId !== undefined,
		unresolved,
	);
}

/**
 * The arguments as the model's JSON would carry them: a BigInt becomes its decimal string. An object seen again (a
 * cycle, or one shared between keys) is marked where it recurs rather than walked, so the other keys still fingerprint
 * the call. Recording runs after the
 * call succeeded and must not turn that success into an error, so any value that still fails to serialize is recorded
 * as its type tag.
 */
function wireArguments(args: unknown): ToolCall["arguments"] {
	const seen = new WeakSet<object>();
	try {
		return JSON.parse(
			JSON.stringify(args ?? null, (_key, value: unknown) => {
				if (typeof value === "bigint") return value.toString();
				if (typeof value === "object" && value !== null) {
					if (seen.has(value)) return "[Circular]";
					seen.add(value);
				}
				return value;
			}),
		);
	} catch {
		// `Object.prototype.toString` runs no user code and works on an object with no prototype, where `String` throws.
		return { value: Object.prototype.toString.call(args) };
	}
}

/** The result the loop guard sees for a call that threw. */
function failedCallResult(message: string): AgentToolResult {
	return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * The returned result as the loop guard sees it: a failure only when the tool reports one and it is not a shell
 * command's exit status, which is data (`test -f`, `grep -q`). The cell's own result is left as is.
 */
function loopGuardResult(result: AgentToolResult): AgentToolResult {
	const isError =
		toolResultHasError(result) && !(isRecord(result.details) && typeof result.details.exitCode === "number");
	return isError === (result.isError === true) ? result : { ...result, isError };
}

/** Records a call that never reached its tool: the name resolved to nothing, or the tool refused the bridge. */
function recordRefusedCall(
	options: ToolBridgeOptions,
	name: string,
	args: unknown,
	message: string,
	unresolved: boolean,
): void {
	recordCellToolCall(options, `js-${name}-${crypto.randomUUID()}`, name, args, failedCallResult(message), unresolved);
}

/** The session tool a cell named; a name that resolves to nothing is still a call the loop guard counts. */
function resolveSessionTool(options: ToolBridgeOptions, name: string, args: unknown): AgentTool {
	try {
		return getTool(options.session, name);
	} catch (error) {
		recordRefusedCall(options, name, args, error instanceof Error ? error.message : String(error), true);
		throw error;
	}
}

/**
 * Validate, authorize and run one session tool for a cell, as its direct call
 * would; reports failures as status events. Returns the canonical name and the
 * validated args with the result.
 */
async function runSessionTool(
	tool: AgentTool,
	args: unknown,
	options: ToolBridgeOptions,
): Promise<{ name: string; args: unknown; result: AgentToolResult }> {
	// Wire aliases share every guard, status and bookkeeping path with the canonical tool.
	const name = tool.name;
	if (!isEvalBridgeToolCallable(tool)) {
		const message = `\`${name}\` cannot run through the eval bridge; call the direct \`${name}\` tool.`;
		recordRefusedCall(options, name, args, message, false);
		throw new ToolError(message);
	}
	// FREEFORM tools (e.g. `edit`) take their raw text as `{ input }`, as providers deliver it.
	if (typeof args === "string" && tool.customFormat) args = { input: args };
	const toolCallId = `js-${name}-${crypto.randomUUID()}`;
	// A schema-owned name stays tool data across alternatives. Deleting an
	// invalid value to make another branch match could select a different operation.
	// Harness `i` is dropped here exactly as `extractIntent` drops it on the direct
	// path, so tools see identical args from both entry points.
	const intentIsDeclared = schemaDeclaresIntentField(toolWireSchema(tool));
	const validationArgs = isRecord(args) ? { ...args } : args;
	if (isRecord(validationArgs) && !intentIsDeclared) delete validationArgs[INTENT_FIELD];
	let validatedArgs: unknown;
	try {
		// Script-written args: `__parseError`/`__rawJson` keys are forged, so lenience strips them.
		validatedArgs = validateAgentToolArguments(
			tool,
			{ type: "toolCall", id: toolCallId, name, arguments: validationArgs as Record<string, unknown> },
			"payload",
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// The echoed arguments would make every varying id a different failure.
		const failure = failedCallResult(message.split("\n\nReceived arguments:", 1)[0]!);
		recordCellToolCall(options, toolCallId, name, validationArgs, failure);
		options.emitStatus?.({ op: name, error: message });
		throw error;
	}
	let settled = false;
	const isMcpTool = "mcpServerName" in tool && typeof tool.mcpServerName === "string";
	const onUpdate: AgentToolUpdateCallback | undefined =
		options.emitStatus && isMcpTool
			? partial => {
					if (settled || !isRecord(partial.details)) return;
					const progress = parseMCPProgress(partial.details.progress);
					if (progress) options.emitStatus?.({ op: "mcp_progress", id: toolCallId, tool: name, ...progress });
				}
			: undefined;
	let result: AgentToolResult;
	try {
		// An omp session tool bounds its own work (bash/task/wait carry timeouts), so it pauses the cell's
		// runtime-work watchdog instead of letting a slow call kill the VM; an external MCP server may never
		// answer, so its calls stay charged to the cell. The turn's signal reaches both. Without a status
		// sink the pause wrapper is a no-op.
		result = await withBridgeTimeoutPause(isMcpTool ? undefined : options.emitStatus, async () => {
			try {
				// The script parses the result, so it gets the whole result, not the model's display of it.
				const context = options.session.getToolContext?.();
				return await tool.execute(
					toolCallId,
					validatedArgs,
					options.signal,
					onUpdate,
					context && { ...context, programmatic: true, parentToolCallId: options.parentToolCallId },
				);
			} finally {
				settled = true;
			}
		});
		if (name === "todo") {
			// A bridged call emits no `todo` toolResult entry, the only thing branch
			// rehydration reads; without this the in-memory update is lost on the
			// next resume/rewind/fork and stale todos trigger a false reminder.
			const phases = committedTodoPhases(result);
			if (phases) options.session.commitTodoPhases?.(phases);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// An interrupted call is no failure of the call: an aborted parallel cell must not look like a loop.
		if (!options.signal?.aborted && !(error instanceof ToolAbortError)) {
			recordCellToolCall(options, toolCallId, name, validatedArgs, failedCallResult(message));
		}
		options.emitStatus?.({ op: name, error: message });
		throw error;
	}
	// Recorded once, outside the try: a failure to record must not record the same call again as a failure.
	recordCellToolCall(options, toolCallId, name, validatedArgs, loopGuardResult(result));
	return { name, args: validatedArgs, result };
}
