/**
 * Host-side handler for the eval `agent()` helper.
 */
import { type } from "@oh-my-pi/omptype";
import type { AsyncJob, AsyncJobManagerApi } from "../async";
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
import { agentSnapshot, type EvalHandleSnapshot } from "./handle-bridge";
import type { JsStatusEvent } from "./js/shared/types";

/** Synthetic bridge name reserved for the `agent()` helper across both runtimes. */
export const EVAL_AGENT_BRIDGE_NAME = "__agent__";

interface AgentHandleEntry {
	ownerId: string;
	generation: number;
	job?: AsyncJob;
	snapshot?: EvalHandleSnapshot;
	evictionTimer?: NodeJS.Timeout;
}

const AGENT_HANDLE_RETENTION_MS = 30 * 60 * 1000;
type AgentHandleEntries = Map<string, Map<number, AgentHandleEntry>>;
const agentHandles = new WeakMap<AsyncJobManagerApi, AgentHandleEntries>();

function deleteAgentHandleEntry(
	entries: AgentHandleEntries,
	id: string,
	byGeneration: Map<number, AgentHandleEntry>,
	entry: AgentHandleEntry,
): void {
	if (byGeneration.get(entry.generation) !== entry) return;
	clearTimeout(entry.evictionTimer);
	byGeneration.delete(entry.generation);
	if (byGeneration.size === 0 && entries.get(id) === byGeneration) {
		entries.delete(id);
	}
}

function armAgentHandleEviction(
	entries: AgentHandleEntries,
	id: string,
	byGeneration: Map<number, AgentHandleEntry>,
	entry: AgentHandleEntry,
): void {
	clearTimeout(entry.evictionTimer);
	const timer = setTimeout(() => {
		deleteAgentHandleEntry(entries, id, byGeneration, entry);
	}, AGENT_HANDLE_RETENTION_MS);
	timer.unref?.();
	entry.evictionTimer = timer;
}

function captureAgentHandleSnapshot(
	entries: AgentHandleEntries,
	id: string,
	byGeneration: Map<number, AgentHandleEntry>,
	entry: AgentHandleEntry,
	job: AsyncJob | undefined,
): EvalHandleSnapshot | undefined {
	if (byGeneration.get(entry.generation) !== entry) return undefined;
	if (entry.snapshot) return entry.snapshot;
	if (!job || job.status === "running") return undefined;
	const snapshot = agentSnapshot({ kind: "agent", id }, job);
	entry.snapshot = snapshot;
	entry.job = undefined;
	armAgentHandleEviction(entries, id, byGeneration, entry);
	return snapshot;
}

/** Track one agent job generation so its settled snapshot remains resolvable after job-row eviction. */
export function retainAgentHandleJob(ownerId: string, id: string, manager: AsyncJobManagerApi, job: AsyncJob): void {
	let entries = agentHandles.get(manager);
	if (!entries) {
		entries = new Map();
		agentHandles.set(manager, entries);
	}
	let byGeneration = entries.get(id);
	if (!byGeneration) {
		byGeneration = new Map();
		entries.set(id, byGeneration);
	}
	const existing = byGeneration.get(job.generation);
	if (existing) {
		if (!existing.snapshot && job.status !== "running") {
			captureAgentHandleSnapshot(entries, id, byGeneration, existing, job);
		}
		return;
	}
	const entry: AgentHandleEntry = { ownerId, generation: job.generation, job };
	byGeneration.set(job.generation, entry);
	if (job.status !== "running") {
		captureAgentHandleSnapshot(entries, id, byGeneration, entry, job);
		return;
	}
	const trackedEntries = entries;
	const trackedByGeneration = byGeneration;
	void job.promise.finally(() => {
		const current = manager.getJob(id);
		const settledJob =
			current && current.generation === job.generation && current.ownerId === job.ownerId ? current : job;
		if (!captureAgentHandleSnapshot(trackedEntries, id, trackedByGeneration, entry, settledJob)) {
			deleteAgentHandleEntry(trackedEntries, id, trackedByGeneration, entry);
		}
	});
}

/** Resolve a retained settled agent handle entry and its generation for an owner and job manager. */
export function getAgentHandleEntrySnapshot(
	ownerId: string,
	id: string,
	manager: AsyncJobManagerApi,
	generation?: number,
): { snapshot: EvalHandleSnapshot; generation: number } | undefined {
	const entries = agentHandles.get(manager);
	const byGeneration = entries?.get(id);
	if (!entries || !byGeneration || byGeneration.size === 0) return undefined;
	let entry: AgentHandleEntry | undefined;
	if (generation !== undefined) {
		entry = byGeneration.get(generation);
	} else {
		for (const candidate of byGeneration.values()) {
			entry = candidate;
		}
	}
	if (!entry || entry.ownerId !== ownerId) return undefined;
	if (entry.snapshot) return { snapshot: entry.snapshot, generation: entry.generation };
	const current = entry.job ? manager.getJob(id) : undefined;
	const job =
		entry.job && current && current.generation === entry.job.generation && current.ownerId === entry.job.ownerId
			? current
			: entry.job;
	const snapshot = captureAgentHandleSnapshot(entries, id, byGeneration, entry, job);
	return snapshot ? { snapshot, generation: entry.generation } : undefined;
}

/** Resolve a retained settled agent handle snapshot for an owner and job manager. */
export function getAgentHandleSnapshot(
	ownerId: string,
	id: string,
	manager: AsyncJobManagerApi,
	generation?: number,
): EvalHandleSnapshot | undefined {
	return getAgentHandleEntrySnapshot(ownerId, id, manager, generation)?.snapshot;
}

/** Remove every retained agent handle owned by an agent session on a job manager. */
export function releaseAgentHandles(ownerId: string, manager: AsyncJobManagerApi): void {
	const entries = agentHandles.get(manager);
	if (!entries) return;
	for (const [id, byGeneration] of entries) {
		for (const [generation, entry] of byGeneration) {
			if (entry.ownerId !== ownerId) continue;
			clearTimeout(entry.evictionTimer);
			byGeneration.delete(generation);
		}
		if (byGeneration.size === 0) entries.delete(id);
	}
	if (entries.size === 0) agentHandles.delete(manager);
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
	/** Actual async job id when registration suffixed it to avoid colliding with an active job row. */
	jobId?: string;
	generation?: number;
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
		const jobId = manager.register(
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
					return result.text;
				} catch (error) {
					if (error instanceof StructuredSubagentError) throw new ToolError(error.message);
					throw error;
				}
			},
			{ id, agentId: id, ownerId },
		);
		const registeredJob = manager.getJob(jobId);
		if (registeredJob) {
			retainAgentHandleJob(ownerId, jobId, manager, registeredJob);
		}
		return {
			id,
			agent: policy.agentName,
			...(jobId !== id ? { jobId } : {}),
			...(registeredJob ? { generation: registeredJob.generation } : {}),
		};
	} catch (error) {
		if (error instanceof StructuredSubagentError) throw new ToolError(error.message);
		throw error;
	}
}
