import { isRecord } from "@oh-my-pi/pi-utils";
import {
	isServiceTierInheritSettingValue,
	SERVICE_TIER_INHERIT_SETTING_VALUES,
	type ServiceTierInheritSettingValue,
} from "../config/service-tier";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import { createEvalCustomTools, describeEvalTools } from "../task/eval-tools";
import {
	invalidModelSelectorReason,
	normalizeModelSelector,
	resolveEffectiveSubagentPolicy,
} from "../task/structured-subagent";
import { type WorkPoolPeekResult, type WorkPoolStatus, WorkPoolRegistry } from "../task/workpool";
import type { ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";
import type { JsStatusEvent } from "./js/shared/types";

/** Synthetic bridge name reserved for eval work pools. */
export const EVAL_WORKPOOL_BRIDGE_NAME = "__workpool__";

interface EvalWorkpoolBridgeOptions {
	session: ToolSession;
	signal?: AbortSignal;
	emitStatus?: (event: JsStatusEvent) => void;
}

export type EvalWorkpoolResult =
	| { name: string; agent: string; limit: number }
	| { ids: string[] }
	| WorkPoolStatus
	| WorkPoolPeekResult
	| { dropped: string[] };

function requireRecord(args: unknown): Record<string, unknown> {
	if (!isRecord(args)) throw new ToolError("workpool() arguments must be an object");
	return args;
}

function requireName(args: Record<string, unknown>): string {
	if (typeof args.name !== "string" || args.name.trim().length === 0) {
		throw new ToolError("workpool operation requires a non-empty name");
	}
	return args.name.trim();
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new ToolError(`workpool ${key} must be a non-empty string`);
	}
	return value.trim();
}

function optionalTools(args: Record<string, unknown>): string[] | undefined {
	if (args.tools === undefined) return undefined;
	if (!Array.isArray(args.tools) || !args.tools.every(tool => typeof tool === "string" && tool.length > 0)) {
		throw new ToolError("workpool tools must be an array of non-empty strings");
	}
	return args.tools;
}

function optionalServiceTier(args: Record<string, unknown>): ServiceTierInheritSettingValue | undefined {
	const value = args.serviceTier;
	if (value === undefined) return undefined;
	if (!isServiceTierInheritSettingValue(value)) {
		const received = typeof value === "string" ? JSON.stringify(value) : String(value);
		throw new ToolError(
			`Invalid \`serviceTier\` value ${received} for workpool(). Expected one of: ${SERVICE_TIER_INHERIT_SETTING_VALUES.join(", ")}.`,
		);
	}
	return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
	const value = args[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new ToolError(`workpool ${key} must be a boolean`);
	return value;
}

function getPool(options: EvalWorkpoolBridgeOptions, name: string) {
	const ownerId = options.session.getAgentId?.() ?? MAIN_AGENT_ID;
	const pool = WorkPoolRegistry.global().get(ownerId, name);
	if (!pool) throw new ToolError(`unknown workpool "${name}"`);
	return pool;
}

/** Create or operate a process-local pool of keep-alive subagents. */
export async function runEvalWorkpool(args: unknown, options: EvalWorkpoolBridgeOptions): Promise<EvalWorkpoolResult> {
	const record = requireRecord(args);
	const op = record.op;
	if (typeof op !== "string") throw new ToolError("workpool() requires an op");

	if (op === "create") {
		const agent = optionalString(record, "agent");
		const requestedName = optionalString(record, "name");
		const context = optionalString(record, "context");
		const tools = optionalTools(record);
		const freshAgents = optionalBoolean(record, "freshAgents");
		const serviceTier = optionalServiceTier(record);
		const model = normalizeModelSelector(record.model);
		const modelProblem = invalidModelSelectorReason(model, "workpool()", {
			settings: options.session.settings,
			invocationKind: "eval",
		});
		if (modelProblem) throw new ToolError(modelProblem);
		// `record.model` is untyped here; only a string survives the selector check above.
		const perCallModel = typeof model === "string" ? model : undefined;
		if (tools?.length && options.session.getPlanModeState?.()?.enabled === true) {
			throw new ToolError("Eval-defined tools are unavailable in plan mode.");
		}
		const policy = await resolveEffectiveSubagentPolicy({
			session: options.session,
			invocationKind: "eval",
			assignment: `Create workpool ${requestedName ?? agent ?? "worker"}`,
			...(agent ? { agent } : {}),
			...(perCallModel !== undefined ? { perCallModel } : {}),
			...(serviceTier !== undefined ? { serviceTier } : {}),
		});
		const customTools = tools?.length
			? createEvalCustomTools(options.session, await describeEvalTools(options.session, tools, options.signal))
			: [];
		const ownerId = options.session.getAgentId?.() ?? MAIN_AGENT_ID;
		const registry = WorkPoolRegistry.global();
		let name = requestedName ?? `${policy.agentName}-pool`;
		if (!requestedName) {
			const base = name;
			let suffix = 2;
			while (registry.get(ownerId, name) || options.session.asyncJobManager?.getJob(name)) {
				name = `${base}-${suffix++}`;
			}
		}
		const pool = registry.create(options.session, {
			name,
			policy,
			...(perCallModel !== undefined ? { model: perCallModel } : {}),
			...(serviceTier !== undefined ? { serviceTier } : {}),
			...(context ? { context } : {}),
			...(freshAgents !== undefined ? { freshAgents } : {}),
			customTools,
		});
		options.emitStatus?.({ op: "workpool", action: "create", pool: name, count: pool.limit() });
		return { name, agent: policy.agentName, limit: pool.limit() };
	}

	const name = requireName(record);
	const pool = getPool(options, name);
	if (op === "push") {
		if (!Array.isArray(record.items) || !record.items.every(item => typeof item === "string")) {
			throw new ToolError("workpool push requires an items string array");
		}
		const ids = pool.push(record.items);
		options.emitStatus?.({ op: "workpool", action: "push", pool: name, count: ids.length });
		return { ids };
	}
	if (op === "status") return pool.status();
	if (op === "peek") return pool.peek();
	if (op === "close") {
		const result = pool.close();
		options.emitStatus?.({ op: "workpool", action: "close", pool: name, count: result.dropped.length });
		return result;
	}
	throw new ToolError(`unknown workpool operation "${op}"`);
}
