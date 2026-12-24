import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { EvalKernelNotRunningError } from "../eval/executor-base";
import { invokeJsTool } from "../eval/js/context-manager";
import { resolveJsKernelIdentity } from "../eval/js";
import { callPythonTool, describePythonTools } from "../eval/py/executor";
import { resolvePythonKernelIdentity } from "../eval/py";
import type { EvalToolDescriptor, EvalToolInvokeResult } from "../eval/types";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";
import { schemaDeclaresIntentField } from "../utils/tool-schema";

import type { Settings } from "../config/settings";
import { cfgEvalToolsEnabled } from "../eval/settings";
import { normalizeToolName } from "../tools/builtin-names";
import { resolveBuiltinToolPlan } from "../tools/registry";
import type { AgentDefinition } from "./types";
import { cfgTaskMaxRecursionDepth } from "./settings";
import { resolveSubagentToolNames } from "./tool-plan";

interface EvalToolQueryResult {
	tools: EvalToolDescriptor[];
	missing: string[];
}

async function queryPythonTools(
	session: ToolSession,
	names: string[],
	signal?: AbortSignal,
): Promise<EvalToolQueryResult> {
	try {
		return await describePythonTools(names, {
			...resolvePythonKernelIdentity(session),
			toolSession: session,
			signal,
		});
	} catch (error) {
		if (error instanceof EvalKernelNotRunningError) return { tools: [], missing: names };
		throw error;
	}
}

async function queryJsTools(session: ToolSession, names: string[], signal?: AbortSignal): Promise<EvalToolQueryResult> {
	try {
		const result = await invokeJsTool(
			{ op: "describe", names },
			{ ...resolveJsKernelIdentity(session), session, signal },
		);
		if (!result.ok) throw new ToolError(result.error);
		if (!("tools" in result)) throw new ToolError("JavaScript tool describe request returned an invalid response");
		return { tools: result.tools, missing: result.missing };
	} catch (error) {
		if (error instanceof EvalKernelNotRunningError) return { tools: [], missing: names };
		throw error;
	}
}

async function queryAllEvalTools(
	session: ToolSession,
	names: string[],
	signal?: AbortSignal,
): Promise<EvalToolDescriptor[]> {
	const [python, js] = await Promise.all([
		queryPythonTools(session, names, signal),
		queryJsTools(session, names, signal),
	]);
	const byName = new Map<string, EvalToolDescriptor>();
	for (const descriptor of [...python.tools, ...js.tools]) {
		const existing = byName.get(descriptor.name);
		if (existing && existing.language !== descriptor.language) {
			throw new ToolError(
				`eval tool "${descriptor.name}" is defined in both the Python and JS kernels; undefine one`,
			);
		}
		byName.set(descriptor.name, descriptor);
	}
	return [...byName.values()];
}

/** Whether this session may expose kernel-defined tools to subagents (`eval.tools.enabled`). */
export function evalToolsEnabled(session: ToolSession): boolean {
	return cfgEvalToolsEnabled.get(session.settings) !== false;
}

/** Resolve named kernel-defined tools for a child session. */
export async function describeEvalTools(
	session: ToolSession,
	names: readonly string[],
	signal?: AbortSignal,
): Promise<EvalToolDescriptor[]> {
	const requested = [...new Set(names.filter(name => name.length > 0))];
	if (requested.length === 0) return [];
	if (!evalToolsEnabled(session)) {
		throw new ToolError("Eval-defined tools are disabled; set eval.tools.enabled=true to expose them to subagents.");
	}
	const tools = await queryAllEvalTools(session, requested, signal);
	const found = new Set(tools.map(tool => tool.name));
	const missing = requested.filter(name => !found.has(name));
	if (missing.length > 0) {
		const available = (await listEvalTools(session, signal))
			.map(tool => tool.name)
			.sort((left, right) => left.localeCompare(right));
		throw new ToolError(
			`Unknown eval tool(s): ${missing.join(", ")}. Define them with @tool (Python) or tool(fn, {…}) (JS) in an eval cell first. Available: ${available.join(", ") || "none"}`,
		);
	}
	const byName = new Map(tools.map(tool => [tool.name, tool]));
	return requested.flatMap(name => {
		const descriptor = byName.get(name);
		return descriptor ? [descriptor] : [];
	});
}

export interface ChildToolPlanContext {
	agent: AgentDefinition;
	structured: boolean;
	settings: Settings;
}

export interface SplitTaskToolsResult {
	/** Requested built-in names (original spelling) supplied by the child's effective tool plan. */
	builtinNames: string[];
	/** Remaining requested tool names (original spelling) to resolve as eval-defined tools. */
	evalNames: string[];
}

/**
 * Exact set of canonical built-in and hidden tool names `createTools` will
 * construct for a child subagent under `context.settings`.
 */
export async function resolveChildBuiltinToolNames(
	session: ToolSession,
	context: ChildToolPlanContext,
): Promise<ReadonlySet<string>> {
	const maxRecursionDepth = cfgTaskMaxRecursionDepth.get(context.settings);
	const childDepth = (session.taskDepth ?? 0) + 1;
	const atMaxDepth = maxRecursionDepth >= 0 && childDepth >= maxRecursionDepth;
	const planned = resolveSubagentToolNames(context.agent, {
		settings: context.settings,
		structured: context.structured,
		atMaxDepth,
		restrictToolNames: false,
	});
	// Mirror the child session fields `buildBuiltinToolPlan` reads without
	// probing external Python binaries or leaking parent-only goal/model state.
	const childSession: ToolSession = {
		cwd: session.cwd,
		hasUI: false,
		settings: context.settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		taskDepth: childDepth,
		restrictToolNames: false,
		requireYieldTool: context.structured,
		enableLsp: session.enableLsp,
		skipPythonPreflight: true,
	};
	const plan = await resolveBuiltinToolPlan(childSession, planned);
	return new Set(plan.names.map(normalizeToolName));
}

/**
 * Partition requested `task.tools` names into built-in/hidden tools the child
 * session will actually receive and eval-tool names to look up.
 *
 * Canonicalization is used only to match against `childBuiltins`; original
 * spelling is preserved for notices and eval lookup so names like `search` or
 * `Read` are never rewritten to `grep` or `read`. When `registeredEvalNames`
 * contains an exact match for a non-canonical spelling (for example, an eval
 * tool named `search` or `Read`), the eval tool is kept instead of dropped.
 */
export function splitRequestedTools(
	names: readonly string[],
	childBuiltins: ReadonlySet<string>,
	registeredEvalNames?: ReadonlySet<string>,
): SplitTaskToolsResult {
	const builtinNames: string[] = [];
	const evalNames: string[] = [];
	for (const name of names) {
		const canonical = normalizeToolName(name);
		const isEvalShadow = name !== canonical && registeredEvalNames?.has(name) === true;
		if (childBuiltins.has(canonical) && !isEvalShadow) {
			builtinNames.push(name);
		} else {
			evalNames.push(name);
		}
	}
	return { builtinNames, evalNames };
}

/** List every tool currently defined across retained eval kernels. */
export async function listEvalTools(session: ToolSession, signal?: AbortSignal): Promise<EvalToolDescriptor[]> {
	if (!evalToolsEnabled(session)) return [];
	return await queryAllEvalTools(session, [], signal);
}

function stripHarnessIntent(
	params: Record<string, unknown>,
	parameters: Record<string, unknown>,
): Record<string, unknown> {
	if (!Object.hasOwn(params, INTENT_FIELD)) return params;
	if (schemaDeclaresIntentField(parameters)) return params;
	const { [INTENT_FIELD]: _intent, ...args } = params;
	return args;
}

function resultText(value: unknown): string {
	if (typeof value === "string") return value || "(empty result)";
	if (value === null || value === undefined) return "(no result)";
	return JSON.stringify(value, null, 2) ?? String(value);
}

function errorResult(
	name: string,
	language: EvalToolDescriptor["language"],
	error: string,
): AgentToolResult<{ evalTool: string; language: EvalToolDescriptor["language"]; isError: boolean }> {
	return {
		content: [{ type: "text", text: error }],
		details: { evalTool: name, language, isError: true },
		isError: true,
	};
}

/**
 * Materialize kernel-defined descriptors as custom tools for a child session.
 *
 * A child keeps these tools in its revive capture for as long as it can be revived,
 * so they hold `session`, whose kernel they call, only weakly: holding it strongly
 * kept the whole spawning session in memory after it parked. Its kernel is gone by
 * then anyway; a call after that reports the tool unavailable.
 */
export function createEvalCustomTools(session: ToolSession, descriptors: EvalToolDescriptor[]): CustomTool[] {
	if (descriptors.length > 0 && !evalToolsEnabled(session)) {
		throw new ToolError("Eval-defined tools are disabled; set eval.tools.enabled=true to expose them to subagents.");
	}
	const owner = new WeakRef(session);
	return descriptors.map(descriptor => evalCustomTool(owner, descriptor));
}

/** One kernel-defined tool. Module-level so its closure holds nothing but `owner` and `descriptor`. */
function evalCustomTool(owner: WeakRef<ToolSession>, descriptor: EvalToolDescriptor): CustomTool {
	return {
		name: descriptor.name,
		label: descriptor.name,
		description: descriptor.description,
		parameters: descriptor.parameters,
		loadMode: "essential",
		async execute(toolCallId, rawParams, _onUpdate, _ctx, signal) {
			const session = owner.deref();
			if (!session) {
				return errorResult(
					descriptor.name,
					descriptor.language,
					`The session whose ${descriptor.language} kernel defined "${descriptor.name}" has ended.`,
				);
			}
			const params = isRecord(rawParams) ? rawParams : {};
			const args = stripHarnessIntent(params, descriptor.parameters);
			let result: EvalToolInvokeResult;
			try {
				if (descriptor.language === "python") {
					result = await callPythonTool(descriptor.name, args, {
						...resolvePythonKernelIdentity(session),
						toolSession: session,
						parentToolCallId: toolCallId,
						signal,
					});
				} else {
					const jsResult = await invokeJsTool(
						{ op: "call", name: descriptor.name, args },
						{ ...resolveJsKernelIdentity(session), session, parentToolCallId: toolCallId, signal },
					);
					result =
						"tools" in jsResult ? { ok: false, error: "JavaScript tool call returned a descriptor" } : jsResult;
				}
			} catch (error) {
				if (error instanceof EvalKernelNotRunningError) {
					return errorResult(descriptor.name, descriptor.language, error.message);
				}
				throw error;
			}
			if (!result.ok) return errorResult(descriptor.name, descriptor.language, result.error);
			return {
				content: [{ type: "text", text: resultText(result.value) }],
				details: { evalTool: descriptor.name, language: descriptor.language },
			};
		},
	};
}
