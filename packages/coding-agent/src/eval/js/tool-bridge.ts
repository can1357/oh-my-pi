import {
	type AgentTool,
	type AgentToolContext,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	validateAgentToolArguments,
} from "@oh-my-pi/pi-agent-core";
import { type ImageContent, toolWireSchema } from "@oh-my-pi/pi-ai";
import { formatDuration, isRecord } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import type { ToolSession } from "../../tools";
import { committedTodoPhases } from "../../tools/todo";
import { parseMCPProgress } from "../../tools/mcp-progress";
import { ToolError } from "../../tools/tool-errors";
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
	/** Share one directory policy across bridged writes and mid-cell journal reads. */
	touchLog?: CellTouchLog;
	/** Optional byte limit enforced by ReadTool on programmatic `:raw` reads. */
	maxRawBytes?: number;
	/** Disable multi-path delimiter splitting (`;`/`,`/whitespace) in ReadTool. */
	singlePathOnly?: boolean;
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
			hasError?: boolean;
	  };
function toolResultHasError(result: AgentToolResult): boolean {
	if (isRecord(result) && result.isError === true) return true;
	return isRecord(result.details) && result.details.isError === true;
}

/** Look up a session tool by name, throwing if absent. */
export function getTool(session: ToolSession, name: string): AgentTool {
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
		case "bash":
			return withError({
				op: "run",
				cmd: record.command,
				code: typeof details.exitCode === "number" ? details.exitCode : undefined,
				output: text.slice(0, 500),
			});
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
	if (hasError) value.hasError = true;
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

/** Per-runtime gates applied to bridged tool dispatch. */
export interface SessionToolDispatchPolicy {
	/** When set, any synthetic `__*` bridge not in this set fails closed. */
	allowedBridges?: ReadonlySet<string>;
	/** Optional runtime-specific error message when a synthetic bridge is disallowed. */
	disallowedBridgeMessage?: (name: string) => string | undefined;
	/**
	 * Authorize an agent or workpool launch; resolves to the (possibly rewritten) args. It also gates the session's
	 * `task` tool as an `"agent"` launch, where the verdict only allows or denies: `task` takes its own argument
	 * shape, so a rewrite meant for `agent()` args is not applied.
	 */
	authorizeSubagent?: (kind: "agent" | "workpool", args: unknown) => Promise<unknown>;
	/** Sanitize `judge`/`judge_batch` args before dispatch. */
	sanitizeJudgmentArgs?: (kind: "judge" | "judge_batch", args: unknown) => Promise<unknown>;
	/** Throw or reject to stop a prelude call before anything of it runs. */
	validatePreludeCall?: (name: string, parameters: unknown) => Promise<void> | void;
}

/**
 * Build the tool context for bridged calls from the session context, or undefined if none. The read restrictions
 * (`maxRawBytes`, `singlePathOnly`) ride on that context, and a context cannot be made up without the session's
 * own, so a call that asks for them without one fails closed instead of running unrestricted.
 */
export function buildBridgeToolContext(
	options: Pick<ToolBridgeOptions, "session" | "parentToolCallId" | "maxRawBytes" | "singlePathOnly">,
): AgentToolContext | undefined {
	const baseContext = options.session.getToolContext?.();
	if (!baseContext) {
		if (options.maxRawBytes !== undefined || options.singlePathOnly) {
			throw new ToolError(
				"Cannot apply the requested read restrictions (maxRawBytes, singlePathOnly): the session exposes no tool context to carry them.",
			);
		}
		return undefined;
	}
	// A bridge may tighten the session's read restrictions, never loosen them.
	const maxRawBytes =
		baseContext.maxRawBytes !== undefined && options.maxRawBytes !== undefined
			? Math.min(baseContext.maxRawBytes, options.maxRawBytes)
			: options.maxRawBytes;
	return {
		...baseContext,
		programmatic: true,
		parentToolCallId: options.parentToolCallId,
		...(maxRawBytes !== undefined ? { maxRawBytes } : {}),
		...(options.singlePathOnly ? { singlePathOnly: true } : {}),
	};
}

export function callSessionTool(
	name: string,
	args: unknown,
	options: ToolBridgeOptions,
	policy?: SessionToolDispatchPolicy,
): Promise<ToolValue> {
	return withEvalBridgeToolCall(options.session.toolCommands, () => dispatchSessionTool(name, args, options, policy));
}

async function runEvalPreludeCall(
	args: unknown,
	options: ToolBridgeOptions,
	policy?: SessionToolDispatchPolicy,
): Promise<ToolValue> {
	const request = parsePreludeRequest(args);
	const toolCallId = `prelude-${request.name}-${crypto.randomUUID()}`;
	try {
		// The runtime's verdict comes before anything of the prelude runs, its `describeCall` included.
		if (policy?.validatePreludeCall) {
			await policy.validatePreludeCall(request.name, request.parameters);
		}
		// Drop the call if the cell was aborted while the policy (an approval prompt) was deciding.
		options.signal?.throwIfAborted();
		const info = describePreludeCall(options.session, request.name, request.parameters, options.cellTimeoutMs);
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

async function dispatchSessionTool(
	name: string,
	args: unknown,
	options: ToolBridgeOptions,
	policy?: SessionToolDispatchPolicy,
): Promise<ToolValue> {
	if (name.startsWith("__") && policy?.allowedBridges && !policy.allowedBridges.has(name)) {
		throw new ToolError(policy.disallowedBridgeMessage?.(name) ?? `Bridge ${name} is not enabled in this runtime.`);
	}
	if (name === "__prelude__") {
		return await runEvalPreludeCall(args, options, policy);
	}
	if (name === EVAL_COMPLETION_BRIDGE_NAME) {
		return await runEvalCompletion(args, options);
	}
	if (name === EVAL_JUDGMENT_BRIDGE_NAME) {
		const effectiveArgs = policy?.sanitizeJudgmentArgs ? await policy.sanitizeJudgmentArgs("judge", args) : args;
		options.signal?.throwIfAborted();
		return await runEvalJudgment(effectiveArgs, options);
	}
	if (name === EVAL_JUDGMENT_BATCH_BRIDGE_NAME) {
		const effectiveArgs = policy?.sanitizeJudgmentArgs
			? await policy.sanitizeJudgmentArgs("judge_batch", args)
			: args;
		options.signal?.throwIfAborted();
		return await runEvalJudgmentBatch(effectiveArgs, options);
	}
	if (name === EVAL_AGENT_BRIDGE_NAME) {
		const effectiveArgs = policy?.authorizeSubagent ? await policy.authorizeSubagent("agent", args) : args;
		options.signal?.throwIfAborted();
		return await runEvalAgent(effectiveArgs, options);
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
		const effectiveArgs = policy?.authorizeSubagent ? await policy.authorizeSubagent("workpool", args) : args;
		options.signal?.throwIfAborted();
		return await runEvalWorkpool(effectiveArgs, options);
	}
	if (name === EVAL_MCP_BRIDGE_NAME) {
		return await runEvalMcpCall(args, options);
	}
	if (name.startsWith("__")) {
		throw new ToolError(`Unknown eval bridge operation: ${name}`);
	}
	const tool = getTool(options.session, name);
	// `tool.task(...)` launches subagents as `agent()` does, so the runtime's launch policy gates it too; the
	// canonical name covers a wire alias. The verdict only allows or denies (see `authorizeSubagent`).
	if (tool.name === "task" && policy?.authorizeSubagent) {
		await policy.authorizeSubagent("agent", args);
		options.signal?.throwIfAborted();
	}
	const call = await runSessionTool(tool, args, options);
	return bridgeValueFromToolResult(call.name, call.args, call.result, options.emitStatus);
}

/** An MCP eval namespace method (`github.search(…)`): the tool's own call, mapped by `mcpNamespaceValue`. */
async function runEvalMcpCall(args: unknown, options: ToolBridgeOptions): Promise<MCPNamespaceValue> {
	const request = parseMCPNamespaceCall(args);
	const tool = getTool(options.session, request.tool);
	if (!isEvalNamespaceTool(tool)) throw new ToolError(`${request.label} is not an MCP namespace method`);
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
 * Validate, authorize and run one session tool for a cell, as its direct call
 * would; reports failures as status events. Returns the canonical name and the
 * validated args with the result.
 */
export async function runSessionTool(
	tool: AgentTool,
	args: unknown,
	options: ToolBridgeOptions,
): Promise<{ name: string; args: unknown; result: AgentToolResult }> {
	// Wire aliases share every guard, status and bookkeeping path with the canonical tool.
	const name = tool.name;
	if (!isEvalBridgeToolCallable(tool)) {
		throw new ToolError(`\`${name}\` cannot run through the eval bridge; call the direct \`${name}\` tool.`);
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
		options.emitStatus?.({
			op: name,
			error: error instanceof Error ? error.message : String(error),
		});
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
	try {
		// An omp session tool bounds its own work (bash/task/wait carry timeouts), so it pauses the cell's
		// runtime-work watchdog instead of letting a slow call kill the VM; an external MCP server may never
		// answer, so its calls stay charged to the cell. The turn's signal reaches both. Without a status
		// sink the pause wrapper is a no-op.
		const result = await withBridgeTimeoutPause(isMcpTool ? undefined : options.emitStatus, async () => {
			try {
				// The script parses the result, so it gets the whole result, not the model's display of it.
				const bridgeContext = buildBridgeToolContext(options);
				return await tool.execute(toolCallId, validatedArgs, options.signal, onUpdate, bridgeContext);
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
		return { name, args: validatedArgs, result };
	} catch (error) {
		options.emitStatus?.({
			op: name,
			error: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}
}
