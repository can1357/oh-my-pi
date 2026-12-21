/**
 * Host-side handler for the eval `agent()` helper.
 */
import { type } from "@oh-my-pi/omptype";
import type { AsyncJobManagerApi } from "../async";
import type { Settings } from "../config/settings";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import { createEvalCustomTools, describeEvalTools } from "../task/eval-tools";
import {
	buildStructuredSubagentRecoveryHint,
	invalidModelSelectorReason,
	normalizeModelSelector,
	reserveStructuredSubagentId,
	resolveEffectiveSubagentPolicy,
	runStructuredSubagent,
	StructuredSubagentError,
	type StructuredSubagentIsolationControls,
	type StructuredSubagentResult,
} from "../task/structured-subagent";
import type { AgentProgress, SingleResult, StructuredSubagentSchemaMode } from "../task/task-details";
import type { NestedRepoPatch } from "../task/task-details";
import type { ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";
import { assertEvalSpawnBudget } from "./budget-bridge";
import type { EvalHandleSnapshot } from "./handle-bridge";
import type { JsStatusEvent } from "./js/shared/types";

/** Synthetic bridge name reserved for the `agent()` helper across both runtimes. */
export const EVAL_AGENT_BRIDGE_NAME = "__agent__";

/** Process-local state retained for one eval agent handle. */
export interface AgentHandleEntry {
	ownerId: string;
	manager: WeakRef<AsyncJobManagerApi>;
	settled: boolean;
	snapshot?: EvalHandleSnapshot;
	evictionTimer?: NodeJS.Timeout;
}

const AGENT_HANDLE_RETENTION_MS = 30 * 60 * 1000;
const agentHandles = new Map<string, Map<string, AgentHandleEntry>>();

function deleteAgentHandleEntry(ownerId: string, id: string, entry: AgentHandleEntry): void {
	const ownerEntries = agentHandles.get(ownerId);
	if (ownerEntries?.get(id) !== entry) return;
	clearTimeout(entry.evictionTimer);
	ownerEntries.delete(id);
	if (ownerEntries.size === 0) agentHandles.delete(ownerId);
}

function armAgentHandleEviction(ownerId: string, id: string, entry: AgentHandleEntry): void {
	clearTimeout(entry.evictionTimer);
	const timer = setTimeout(() => {
		deleteAgentHandleEntry(ownerId, id, entry);
	}, AGENT_HANDLE_RETENTION_MS);
	timer.unref?.();
	entry.evictionTimer = timer;
}

function createAgentHandleEntry(ownerId: string, id: string, manager: AsyncJobManagerApi): AgentHandleEntry {
	let ownerEntries = agentHandles.get(ownerId);
	if (!ownerEntries) {
		ownerEntries = new Map();
		agentHandles.set(ownerId, ownerEntries);
	}
	const existing = ownerEntries.get(id);
	if (existing) clearTimeout(existing.evictionTimer);
	const entry: AgentHandleEntry = {
		ownerId,
		manager: new WeakRef(manager),
		settled: false,
	};
	ownerEntries.set(id, entry);
	return entry;
}

function settleAgentHandleEntry(
	ownerId: string,
	id: string,
	entry: AgentHandleEntry,
	snapshot: EvalHandleSnapshot,
): void {
	if (agentHandles.get(ownerId)?.get(id) !== entry) return;
	entry.snapshot = snapshot;
	entry.settled = true;
	armAgentHandleEviction(ownerId, id, entry);
}

/** Resolve a retained settled agent handle snapshot for an owner and job manager. */
export function getAgentHandleSnapshot(
	ownerId: string,
	id: string,
	manager: AsyncJobManagerApi,
): EvalHandleSnapshot | undefined {
	const ownerEntries = agentHandles.get(ownerId);
	const entry = ownerEntries?.get(id);
	if (!entry) return undefined;
	const entryManager = entry.manager.deref();
	if (!entryManager) {
		deleteAgentHandleEntry(ownerId, id, entry);
		return undefined;
	}
	if (entryManager !== manager || !entry.settled || !entry.snapshot) return undefined;
	return entry.snapshot;
}

/** Refresh an existing retained agent handle snapshot from a settled job observation. */
export function updateAgentHandleSnapshot(
	ownerId: string,
	id: string,
	manager: AsyncJobManagerApi,
	snapshot: EvalHandleSnapshot,
): void {
	const entry = agentHandles.get(ownerId)?.get(id);
	if (!entry || entry.manager.deref() !== manager) return;
	const changed =
		!entry.settled ||
		entry.snapshot?.status !== snapshot.status ||
		entry.snapshot?.text !== snapshot.text ||
		entry.snapshot?.error !== snapshot.error ||
		entry.snapshot?.data !== snapshot.data;
	entry.snapshot = { ...snapshot };
	entry.settled = true;
	if (changed || !entry.evictionTimer) {
		armAgentHandleEviction(ownerId, id, entry);
	}
}

/** Remove every retained agent handle owned by an agent session. */
export function releaseAgentHandles(ownerId: string, manager?: AsyncJobManagerApi): void {
	const ownerEntries = agentHandles.get(ownerId);
	if (!ownerEntries) return;
	if (!manager) {
		for (const entry of ownerEntries.values()) {
			clearTimeout(entry.evictionTimer);
		}
		agentHandles.delete(ownerId);
		return;
	}
	for (const [id, entry] of ownerEntries) {
		const entryManager = entry.manager.deref();
		if (entryManager && entryManager !== manager) continue;
		clearTimeout(entry.evictionTimer);
		ownerEntries.delete(id);
	}
	if (ownerEntries.size === 0) agentHandles.delete(ownerId);
}

const agentArgsSchema = type({
	prompt: "string>0",
	"agent?": "string>0",
	"model?": "string",
	"label?": "string",
	"schema?": "unknown",
	"schemaMode?": "'permissive' | 'strict'",
	"isolated?": "boolean",
	"apply?": "boolean",
	"merge?": "boolean",
	"tools?": "string[]",
	"+": "delete",
});

interface EvalAgentArgs {
	prompt: string;
	agent?: string;
	model?: string;
	label?: string;
	schema?: unknown;
	schemaMode?: StructuredSubagentSchemaMode;
	isolated?: boolean;
	apply?: boolean;
	merge?: boolean;
	tools?: string[];
}

export interface EvalAgentBridgeOptions {
	session: ToolSession;
	signal?: AbortSignal;
	emitStatus?: (event: JsStatusEvent) => void;
}

/** Handle returned immediately after an eval subagent job is registered. */
export interface EvalAgentHandleResult {
	id: string;
	agent: string;
}

export interface EvalAgentResult {
	text: string;
	/** Parsed structured data returned by the child executor. */
	data?: unknown;
	details: {
		agent: string;
		id: string;
		model?: string | string[];
		structured: boolean;
		schemaSource?: "caller" | "agent" | "session";
		schemaMode?: StructuredSubagentSchemaMode;
		schemaStatus?: "valid" | "invalid";
		isolated?: boolean;
		patchPath?: string;
		/** False when `patchPath` is an empty root diff and the work lives in `nestedPatchPaths`. */
		hasRootChanges?: boolean;
		branchName?: string;
		nestedPatches?: NestedRepoPatch[];
		/** On-disk copies of `nestedPatches`, written before the isolation workspace was removed. */
		nestedPatchPaths?: string[];
		changesApplied?: boolean | null;
		isolationSummary?: string;
	};
}

function parseAgentArgs(args: unknown, settings: Settings): EvalAgentArgs {
	const result = agentArgsSchema(args);
	if (result instanceof type.errors) {
		throw new ToolError(`agent() received invalid arguments: ${result.summary}`);
	}
	const model = normalizeModelSelector(result.model);
	const selectorProblem = invalidModelSelectorReason(model, "agent()", { settings, invocationKind: "eval" });
	if (selectorProblem) throw new ToolError(selectorProblem);
	return { ...result, model };
}

function trimToUndefined(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function buildSubagentFailureMessage(agentName: string, result: SingleResult): string {
	const abortReason = trimToUndefined(result.abortReason);
	if (result.aborted && abortReason) return abortReason;
	return (
		trimToUndefined(result.error) ??
		trimToUndefined(result.stderr) ??
		abortReason ??
		`agent() subagent '${agentName}' failed.`
	);
}

async function buildEvalAgentResult(execution: StructuredSubagentResult): Promise<EvalAgentResult> {
	const { result, policy, mergeSummary, changesApplied, artifactsDir } = execution;
	if (result.exitCode !== 0 || result.error || result.aborted) {
		const failureMessage = buildSubagentFailureMessage(policy.agentName, result)
			.replace(/<\/?system-notification>/g, "")
			.trim();
		const recoveryHint = policy.isIsolated ? await buildStructuredSubagentRecoveryHint(result, artifactsDir) : "";
		throw new ToolError(`${failureMessage}${recoveryHint}`);
	}
	if (policy.isIsolated && changesApplied === false) {
		const summary = mergeSummary.replace(/<\/?system-notification>/g, "").trim();
		const recoveryHint = await buildStructuredSubagentRecoveryHint(result, artifactsDir);
		throw new ToolError(
			`agent() isolated apply failed for ${result.id}${summary ? `: ${summary}` : ""}${recoveryHint}`,
		);
	}

	const structuredOutput = result.structuredOutput;
	const structured = structuredOutput?.source !== undefined && structuredOutput.source !== "none";
	if (structured && mergeSummary.includes("<system-notification>")) {
		const recoveryHint = await buildStructuredSubagentRecoveryHint(result, artifactsDir);
		throw new ToolError(
			`agent() isolated nested patch apply failed for ${result.id}: ${mergeSummary.replace(/<\/?system-notification>/g, "").trim()}${recoveryHint}`,
		);
	}

	const hasData = structured && structuredOutput !== undefined && Object.hasOwn(structuredOutput, "data");
	const data = structuredOutput?.data;
	const text = structured ? result.output : result.output + mergeSummary;
	const schemaSource = structuredOutput?.source === "none" ? undefined : structuredOutput?.source;
	const schemaMode = structured ? structuredOutput?.mode : undefined;
	const schemaStatus = structuredOutput?.status === "unavailable" ? undefined : structuredOutput?.status;
	const model = result.resolvedModel ?? policy.modelOverride;
	const nestedPatches = result.nestedPatches?.length ? result.nestedPatches : undefined;
	const isolationSummary = mergeSummary ? mergeSummary.trim() : undefined;
	return {
		text,
		...(hasData ? { data } : {}),
		details: {
			agent: result.agent,
			id: result.id,
			...(model !== undefined ? { model } : {}),
			structured,
			...(schemaSource !== undefined ? { schemaSource } : {}),
			...(schemaMode !== undefined ? { schemaMode } : {}),
			...(schemaStatus !== undefined ? { schemaStatus } : {}),
			...(policy.isIsolated ? { isolated: true, changesApplied } : {}),
			...(result.patchPath !== undefined ? { patchPath: result.patchPath } : {}),
			...(result.hasRootChanges !== undefined ? { hasRootChanges: result.hasRootChanges } : {}),
			...(result.branchName !== undefined ? { branchName: result.branchName } : {}),
			...(nestedPatches !== undefined ? { nestedPatches } : {}),
			...(result.nestedPatchPaths?.length ? { nestedPatchPaths: result.nestedPatchPaths } : {}),
			...(isolationSummary !== undefined ? { isolationSummary } : {}),
		},
	};
}

/** Register a background subagent and return its handle immediately. */
export async function runEvalAgent(args: unknown, options: EvalAgentBridgeOptions): Promise<EvalAgentHandleResult> {
	const parsed = parseAgentArgs(args, options.session.settings);
	assertEvalSpawnBudget(options.session);
	if (parsed.tools?.length && options.session.getPlanModeState?.()?.enabled === true) {
		throw new ToolError("Eval-defined tools are unavailable in plan mode.");
	}

	const isolation: StructuredSubagentIsolationControls | undefined =
		Object.hasOwn(parsed, "isolated") || Object.hasOwn(parsed, "apply") || Object.hasOwn(parsed, "merge")
			? {
					...(parsed.isolated !== undefined ? { requested: parsed.isolated } : {}),
					...(parsed.merge === false ? { merge: "patch" } : {}),
					...(parsed.apply !== undefined ? { apply: parsed.apply } : {}),
				}
			: undefined;
	const customTools = parsed.tools?.length
		? createEvalCustomTools(options.session, await describeEvalTools(options.session, parsed.tools, options.signal))
		: undefined;

	try {
		const policy = await resolveEffectiveSubagentPolicy({
			session: options.session,
			invocationKind: "eval",
			assignment: parsed.prompt,
			...(parsed.agent !== undefined ? { agent: parsed.agent } : {}),
			...(parsed.model !== undefined ? { perCallModel: parsed.model } : {}),
			...(Object.hasOwn(parsed, "schema") ? { outputSchema: parsed.schema } : {}),
			...(parsed.schemaMode !== undefined ? { schemaMode: parsed.schemaMode } : {}),
			...(isolation ? { isolation } : {}),
			...(customTools ? { customTools } : {}),
		});
		const manager = options.session.asyncJobManager;
		if (!manager) {
			throw new ToolError("agent() needs the session's async job manager; unavailable here");
		}
		const id = await reserveStructuredSubagentId(options.session, { label: parsed.label });
		const ownerId = options.session.getAgentId?.() ?? MAIN_AGENT_ID;
		const handleEntry = createAgentHandleEntry(ownerId, id, manager);
		try {
			manager.register(
				"task",
				id,
				async ({ signal, reportProgress, markRunning }) => {
					markRunning();
					let latestProgress: AgentProgress | undefined;
					try {
						const execution = await runStructuredSubagent({
							session: options.session,
							invocationKind: "eval",
							assignment: parsed.prompt,
							...(parsed.agent !== undefined ? { agent: parsed.agent } : {}),
							...(parsed.model !== undefined ? { perCallModel: parsed.model } : {}),
							...(Object.hasOwn(parsed, "schema") ? { outputSchema: parsed.schema } : {}),
							...(parsed.schemaMode !== undefined ? { schemaMode: parsed.schemaMode } : {}),
							identity: { id, label: parsed.label },
							...(isolation ? { isolation } : {}),
							...(customTools ? { customTools } : {}),
							retainArtifacts: true,
							keepAlive: true,
							signal,
							onProgress: progress => {
								latestProgress = progress;
								void reportProgress(`Running agent ${progress.id}...`, { progress: [progress] });
							},
						});
						const result = await buildEvalAgentResult(execution);
						await reportProgress(result.text, {
							progress: latestProgress ? [latestProgress] : [],
							evalResult: result,
						});
						settleAgentHandleEntry(
							ownerId,
							id,
							handleEntry,
							signal.aborted
								? {
										kind: "agent",
										id,
										status: "cancelled",
										error: result.text || "Agent cancelled",
									}
								: {
										kind: "agent",
										id,
										status: "completed",
										text: result.text,
										...(Object.hasOwn(result, "data") ? { data: result.data } : {}),
									},
						);
						return result.text;
					} catch (error) {
						const normalized = error instanceof StructuredSubagentError ? new ToolError(error.message) : error;
						const errorText = normalized instanceof Error ? normalized.message : String(normalized);
						settleAgentHandleEntry(
							ownerId,
							id,
							handleEntry,
							signal.aborted
								? {
										kind: "agent",
										id,
										status: "cancelled",
										error: errorText || "Agent cancelled",
									}
								: {
										kind: "agent",
										id,
										status: "failed",
										error: errorText || "Agent failed",
									},
						);
						throw normalized;
					}
				},
				{ id, agentId: id, ownerId },
			);
		} catch (error) {
			deleteAgentHandleEntry(ownerId, id, handleEntry);
			throw error;
		}
		return { id, agent: policy.agentName };
	} catch (error) {
		if (error instanceof StructuredSubagentError) throw new ToolError(error.message);
		throw error;
	}
}
