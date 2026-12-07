/**
 * Core-side driver for an external {@link TaskRuntime}.
 *
 * Native agents never enter this module: they stay on the in-process executor.
 * The driver owns the fail-closed preflight hand-off, bounded progress
 * translation, cancellation/timeout, the `<id>.md` artifact, and the
 * {@link SingleResult} mapping. It writes no `<id>.jsonl`: an external
 * transcript is a read-only projection, never a native revival source.
 */
import * as path from "node:path";
import type { Usage } from "@oh-my-pi/pi-ai";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { AgentRegistry, MAIN_AGENT_ID, type AgentRef } from "../../registry/agent-registry";
import { writeArtifact } from "../../session/artifacts";
import { buildOutputValidator, summarizeValidationFailure } from "../../tools/output-schema-validator";
import { truncateTail } from "../../tools/streaming-output";
import type { AgentProgress, SingleResult, StructuredSubagentOutput } from "../task-details";
import externalTaskPromptTemplate from "../../prompts/tools/external-task-prompt.md" with { type: "text" };
import { oneLineLabel } from "../task-details";
import { spawnRootSessionId } from "../root-session";
import type { EffectiveSubagentPolicy, StructuredSubagentRequest } from "../structured-subagent";
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES } from "../types";
import { cfgTaskAgentIdleTtlMs } from "../settings";
import { IrcBus } from "../../irc/bus";
import { registerLiveExternalAgent, registerPendingExternalAdmission } from "./live-handles";
import { TaskRuntimeRegistry } from "./registry";
import {
	type TaskRuntimeAgentControl,
	type TaskRuntimeAgentDeliveryResult,
	type TaskRuntimeEvent,
	type TaskRuntimeHandle,
	type TaskRuntimeHost,
	type TaskRuntimeSpawnRequest,
	type TaskRuntimeTurnResult,
	type TaskRuntimeUsageReport,
	TaskRuntimeError,
} from "./types";

/** Grace period between cooperative cancel and terminal disposal. */
const EXTERNAL_CANCEL_GRACE_MS = 10_000;
/** Upper bound on each cooperative cleanup step (`cancel`, then `dispose`) before core moves on. */
const EXTERNAL_CLEANUP_TIMEOUT_MS = 5_000;
/** Per-event text cap: a misbehaving runtime cannot grow core's progress buffer unboundedly. */
const EVENT_TEXT_MAX_BYTES = 64 * 1024;
const RECENT_OUTPUT_MAX_BYTES = 8 * 1024;
const RECENT_OUTPUT_MAX_LINES = 8;
const RECENT_TOOLS_MAX = 20;

export interface ExternalRuntimeRunOptions {
	readonly request: StructuredSubagentRequest;
	readonly policy: EffectiveSubagentPolicy;
	readonly id: string;
	readonly artifactsDir: string;
	/** Root captured with the artifact lease by the caller. */
	readonly rootSessionKey?: string;
	readonly maxRuntimeMs: number;
	readonly agentControl: TaskRuntimeAgentControl;
	/**
	 * Lifetime controller shared with the agent-control plane. The driver
	 * aborts it on parent cancel and `task.maxRuntimeMs`; callers that build
	 * the control plane pass the same instance so control admission and
	 * in-flight waits close with the runtime.
	 */
	readonly lifetime?: AbortController;
	/** Called once the runtime admitted the spawn and its live handle is registered. */
	readonly onAdmitted?: () => void;
	/** Cooperative cancel grace before the driver settles a stalled runtime; tests shorten it. */
	readonly cancelGraceMs?: number;
	/** Per-step bound on `cancel` then `dispose` during retirement; tests shorten it. */
	readonly cleanupTimeoutMs?: number;
}

const ABORTED = Symbol("aborted");

/** Bun may type a timer as a number; the Node Timeout's `unref` keeps a pending TTL off the event loop. */
function unrefTimer(timer: NodeJS.Timeout): void {
	timer.unref();
}

/**
 * Resolve with {@link ABORTED} once `signal` aborts, after `graceMs` so a
 * cooperative cancel can still win the race with its own settlement.
 */
function abortRace(signal: AbortSignal, graceMs: number): { promise: Promise<typeof ABORTED>; dispose: () => void } {
	const { promise, resolve } = Promise.withResolvers<typeof ABORTED>();
	let timer: NodeJS.Timeout | undefined;
	const onAbort = () => {
		if (graceMs <= 0) {
			resolve(ABORTED);
			return;
		}
		timer = setTimeout(() => resolve(ABORTED), graceMs);
		unrefTimer(timer);
	};
	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort, { once: true });
	return {
		promise,
		dispose: () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
		},
	};
}

function toUsage(report: TaskRuntimeUsageReport | undefined): Usage | undefined {
	if (!report) return undefined;
	const input = Math.max(0, Math.trunc(report.inputTokens ?? 0));
	const output = Math.max(0, Math.trunc(report.outputTokens ?? 0));
	const cacheRead = Math.max(0, Math.trunc(report.cacheReadTokens ?? 0));
	const cacheWrite = Math.max(0, Math.trunc(report.cacheWriteTokens ?? 0));
	const totalTokens = Math.max(0, Math.trunc(report.totalTokens ?? input + output + cacheRead + cacheWrite));
	const cost = Math.max(0, report.costUsd ?? 0);
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

/**
 * Build the one prompt an external runtime receives.
 *
 * Batch `context` is caller text, so it rides in the prompt as plain text.
 * Nothing is wrapped in OMP's subagent prompt template.
 */
function externalPrompt(request: StructuredSubagentRequest): string {
	const task =
		request.steps?.length === 1 ? request.steps[0].trim() : request.assignment.trim().replace(/\r\n?/g, "\n");
	const context = request.context?.trim();
	return prompt.render(externalTaskPromptTemplate, { task, context }).trimEnd();
}

/** Fail-closed gate for features core cannot honestly support on an external runtime. */
export function assertExternalFeatureSupport(
	request: StructuredSubagentRequest,
	policy: EffectiveSubagentPolicy,
	externalModelRequested: unknown,
	allowPlanMode = false,
): void {
	const fail = (message: string): never => {
		throw new TaskRuntimeError("unsupported", message);
	};
	const runtime = policy.runtimeId;
	if (policy.isIsolated) {
		fail(
			`Runtime "${runtime}" does not support isolated worktrees in this version; spawn without \`isolated: true\` or use a native agent.`,
		);
	}
	if (policy.planMode && !allowPlanMode) {
		fail(
			`Runtime "${runtime}" cannot run in plan mode: core cannot strip a remote agent's write or shell tools. Enable task.external.allowInPlanMode with a runtime that declares readOnlyEnforcement "runtime-mode", or use a native agent.`,
		);
	}
	if (request.customTools?.length) {
		fail(
			`Runtime "${runtime}" cannot receive eval-defined kernel tools; OMP tools are never injected into an external runtime.`,
		);
	}
	if (policy.agent.tools?.length) {
		fail(
			`Agent "${policy.agent.name}" declares OMP tools, which runtime "${runtime}" cannot enforce. Remove the agent's \`tools\` frontmatter; a remote runtime owns its own tool set.`,
		);
	}
	if (policy.agent.model?.length) {
		fail(
			`Agent "${policy.agent.name}" declares an OMP \`model\`; external runtimes select a remote model with \`runtimeModel\` (never through OMP's registry).`,
		);
	}
	if (policy.agent.thinkingLevel !== undefined) {
		fail(
			`Agent "${policy.agent.name}" declares an OMP \`thinkingLevel\`; configure the remote model's reasoning in the runtime profile instead.`,
		);
	}
	if (policy.agent.prewalk !== undefined) {
		fail(`Agent "${policy.agent.name}" declares \`prewalk\`, which only applies to OMP's native model routing.`);
	}
	if (policy.agent.advisor !== undefined) {
		fail(`Agent "${policy.agent.name}" declares \`advisor\`, which only applies to OMP's native sessions.`);
	}
	if (request.workPoolYieldItems?.length) {
		fail(`Runtime "${runtime}" cannot accept workpool items: external runtimes have no OMP \`yield\` tool.`);
	}
	if ((request.steps?.length ?? 0) > 1) {
		fail(`Runtime "${runtime}" does not support stepped spawns in this version; send one prompt per spawn.`);
	}
	if (externalModelRequested !== undefined && externalModelRequested !== null) {
		if (Array.isArray(externalModelRequested)) {
			fail(`Runtime "${runtime}" accepts one opaque remote model selector, not an array.`);
		}
	}
	if (policy.schema.source !== "none" && policy.runtimeCapabilities.structuredOutput === "none") {
		fail(
			`Runtime "${runtime}" cannot honor an output schema: it declares structuredOutput "none". Remove \`outputSchema\`/\`schemaMode\` or use a runtime with "post-hoc-parse".`,
		);
	}
	if (policy.effort !== undefined) {
		fail(
			`Runtime "${runtime}" does not accept OMP \`effort\`; configure the remote model's reasoning level in the runtime itself.`,
		);
	}
}

/** Post-hoc JSON validation for runtimes that cannot expose OMP's `yield` tool. */
function postHocStructuredOutput(
	policy: EffectiveSubagentPolicy,
	output: string,
	exitCode: number,
	error: string | undefined,
): StructuredSubagentOutput | undefined {
	if (policy.schema.source === "none") return undefined;
	if (policy.runtimeCapabilities.structuredOutput !== "post-hoc-parse") return undefined;
	const metadata = (status: StructuredSubagentOutput["status"], data?: unknown, message?: string) =>
		({
			source: policy.schema.source,
			mode: policy.schema.mode,
			status,
			...(data === undefined ? {} : { data }),
			...(message ? { error: message } : {}),
		}) satisfies StructuredSubagentOutput;
	if (exitCode !== 0) return metadata("unavailable", undefined, error);
	let parsed: unknown;
	try {
		parsed = JSON.parse(output) as unknown;
	} catch {
		return metadata("invalid", undefined, "final output is not valid JSON");
	}
	const { validator, error: schemaError } = buildOutputValidator(policy.schema.schema);
	if (schemaError) return metadata("unavailable", undefined, schemaError);
	if (!validator) return metadata("valid", parsed);
	const validation = validator.validate(parsed);
	if (validation.success) return metadata("valid", parsed);
	const summary = summarizeValidationFailure(validation, parsed, validator.requiredFields).message;
	if (policy.schema.mode === "strict") return metadata("invalid", parsed, summary);
	return metadata("valid", parsed, summary);
}

/**
 * Run one external-runtime spawn and settle it as a {@link SingleResult}.
 *
 * The caller has already passed {@link assertExternalFeatureSupport}.
 */
export async function runExternalSubagent(options: ExternalRuntimeRunOptions): Promise<SingleResult> {
	const { request, policy, id, artifactsDir } = options;
	const registry = request.session.taskRuntimeRegistry ?? TaskRuntimeRegistry.global();
	const binding = registry.binding(policy.runtimeId);
	if (!binding || binding.generation !== policy.runtimeGeneration) {
		throw new TaskRuntimeError(
			"cancelled",
			`Task runtime "${policy.runtimeId}" changed or was unloaded after this spawn was admitted.`,
		);
	}
	const runtime = binding.runtime;
	const startedAt = Date.now();
	const prompt = externalPrompt(request);
	const assignment = request.assignment.trim();
	const caps = policy.runtimeCapabilities;
	const controller = options.lifetime ?? new AbortController();
	let abortReason: string | undefined;
	const abort = (reason: string) => {
		abortReason ??= reason;
		if (!controller.signal.aborted) controller.abort();
	};
	/**
	 * Stop the whole lifetime, not only the current turn: once the initial turn
	 * has settled a kept-alive handle must be disposed whoever asked (parent or
	 * the runtime's own `requestCancel`). During the initial turn the normal
	 * cancel-grace path owns settlement, so nothing is disposed early.
	 */
	const stopRuntime = (reason: string) => {
		abort(reason);
		if (turnSettled) void disposeExternal(reason);
	};
	const onParentAbort = () => stopRuntime("Cancelled by parent");
	if (request.signal) {
		if (request.signal.aborted) abort("Cancelled before start");
		else request.signal.addEventListener("abort", onParentAbort, { once: true });
	}
	const onRuntimeRevoked = () => stopRuntime("Task runtime was suspended or unloaded");
	if (policy.runtimeSignal.aborted) abort("Task runtime was suspended or unloaded");
	else policy.runtimeSignal.addEventListener("abort", onRuntimeRevoked, { once: true });
	const timer =
		options.maxRuntimeMs > 0
			? setTimeout(
					() => abort(`Subagent runtime limit exceeded (task.maxRuntimeMs=${options.maxRuntimeMs})`),
					options.maxRuntimeMs,
				)
			: undefined;

	const parentAgentId = request.session.getAgentId?.() ?? MAIN_AGENT_ID;
	const sessionKey =
		options.rootSessionKey ??
		spawnRootSessionId(request.session) ??
		request.session.getSessionId?.() ??
		request.session.getAgentSession?.()?.instanceKey;
	const parentSessionKey = request.session.getAgentSession?.()?.instanceKey;
	// This external agent is a child of the spawning OMP session: its absolute
	// depth is that session's depth + 1, not the session's own depth.
	const taskDepth = (request.session.taskDepth ?? 0) + 1;
	const cancelGraceMs = options.cancelGraceMs ?? EXTERNAL_CANCEL_GRACE_MS;

	const keepAlive = request.keepAlive !== false;
	let idleTimer: NodeJS.Timeout | undefined;
	let turnSettled = false;
	/** Bumped by every runtime status edge so a delivery receipt cannot overwrite a newer one. */
	let statusVersion = 0;
	let releaseLive: (() => void) | undefined;
	let releasePendingAdmission: (() => void) | undefined;
	let disposed = false;
	let handle: TaskRuntimeHandle | undefined;
	let ref: AgentRef | undefined;
	releasePendingAdmission = registerPendingExternalAdmission(id, parentSessionKey ?? sessionKey, () =>
		stopRuntime("Owner session changed"),
	);
	let deliveryBarrierReleased = false;
	let releaseDeliveryBarrier = (): void => {};
	const pendingDeliveries: Array<{
		message: { from: string; body: string; replyTo?: string; progress?: boolean };
		mode: "steer" | "aside" | "followUp";
	}> = [];
	const clearIdleTimer = (): void => {
		if (idleTimer === undefined) return;
		clearTimeout(idleTimer);
		idleTimer = undefined;
	};
	/** Arm the idle TTL only from a genuine idle edge, never from a busy follow-up. */
	const scheduleIdleTtl = (): void => {
		clearIdleTimer();
		if (!keepAlive || !turnSettled || disposed || !ref) return;
		const idleTtlMs = Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(request.session.settings)) || 0);
		if (idleTtlMs <= 0) return;
		idleTimer = setTimeout(() => {
			idleTimer = undefined;
			if (disposed) return;
			const status = handle?.status;
			// A runtime that started work during a slow delivery hand-off may be
			// running without having emitted a `running` edge yet: never reap it.
			if (status === "running" || status === "starting" || handle?.isRunning === true) {
				if (ref) AgentRegistry.global().setStatus(id, "running", ref);
				// A late idle edge is not proof of idleness: keep the TTL alive and
				// wait for the genuine idle edge that follows this work.
				scheduleIdleTtl();
				return;
			}
			void disposeExternal("Idle TTL elapsed");
		}, idleTtlMs);
		unrefTimer(idleTimer);
	};
	/** A follow-up accepted or a runtime `running` edge suspends the idle reaper. */
	const markBusy = (): void => {
		clearIdleTimer();
		if (ref && !disposed) AgentRegistry.global().setStatus(id, "running", ref);
	};
	/** A runtime that reports failure/disposal after a follow-up leaves nothing to keep alive. */
	const retireIfTerminal = (): void => {
		if (!turnSettled) return;
		const status = handle?.status;
		if (status === "failed" || status === "cancelled" || status === "disposed") {
			void disposeExternal(`Runtime handle ${status}`);
		}
	};
	const cleanupTimeoutMs = options.cleanupTimeoutMs ?? EXTERNAL_CLEANUP_TIMEOUT_MS;
	/** Await one cleanup step, but never past the bound (a hung cancel must not block dispose/result). */
	const settleStep = async (start: () => Promise<unknown>, step: string): Promise<void> => {
		const deadline = Promise.withResolvers<void>();
		const timer = setTimeout(() => {
			logger.warn("External runtime cleanup timed out", { agentId: id, step, timeoutMs: cleanupTimeoutMs });
			deadline.resolve();
		}, cleanupTimeoutMs);
		unrefTimer(timer);
		try {
			// Invoke inside the boundary: a runtime that throws synchronously must
			// not skip dispose or escape as an unhandled rejection.
			const work = Promise.resolve().then(start);
			await Promise.race([
				work.then(
					() => {},
					error =>
						logger.debug("External runtime cleanup step failed", {
							agentId: id,
							step,
							error: error instanceof Error ? error.message : String(error),
						}),
				),
				deadline.promise,
			]);
		} finally {
			clearTimeout(timer);
		}
	};
	/** Cancel then dispose one handle; each step is independently bounded. */
	const retireHandle = async (target: TaskRuntimeHandle, reason: string | undefined): Promise<void> => {
		await settleStep(() => target.cancel(reason), "cancel");
		await settleStep(() => target.dispose(), "dispose");
	};
	/**
	 * Detach host-owned state immediately, then run bounded runtime cleanup.
	 * Callers may await the returned promise or drop it; task settlement never
	 * waits for a stalled `cancel`/`dispose`.
	 */
	const disposeExternal = (reason?: string): Promise<void> => {
		if (disposed) return Promise.resolve();
		disposed = true;
		pendingDeliveries.length = 0;
		if (!controller.signal.aborted) controller.abort();
		releasePendingAdmission?.();
		releasePendingAdmission = undefined;
		clearIdleTimer();
		request.signal?.removeEventListener("abort", onParentAbort);
		policy.runtimeSignal.removeEventListener("abort", onRuntimeRevoked);
		releaseLive?.();
		if (ref) {
			AgentRegistry.global().unregister(id, ref);
			ref = undefined;
		}
		const target = handle;
		if (!target) return Promise.resolve();
		return retireHandle(target, reason).catch(error =>
			logger.debug("External runtime retirement failed", {
				agentId: id,
				error: error instanceof Error ? error.message : String(error),
			}),
		);
	};
	let outputBuffer = "";
	let outputBytes = 0;
	let outputTruncatedForEvents = false;
	let recentTailText = "";
	const recentTail: string[] = [];
	const activeTools = new Map<string, { title: string; args: string }>();
	const progress: AgentProgress = {
		index: request.index ?? 0,
		id,
		agent: policy.agent.name,
		agentSource: policy.agent.source,
		status: "running",
		task: prompt,
		assignment,
		description: request.identity?.label,
		lastIntent: undefined,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		...(policy.runtimeModel
			? {
					resolvedModel: policy.runtimeModel,
					resolvedModelIdentity: `${policy.runtimeId}:${policy.runtimeModel}`,
				}
			: {}),
	};
	let usage: Usage | undefined;

	const publish = () => {
		progress.durationMs = Date.now() - startedAt;
		recentTail.splice(0, recentTail.length, ...recentTailText.split("\n").slice(-RECENT_OUTPUT_MAX_LINES));
		progress.recentOutput = recentTail.slice();
		progress.recentTools = progress.recentTools.slice();
		request.onProgress?.({
			...progress,
			recentOutput: progress.recentOutput.slice(),
			recentTools: progress.recentTools,
		});
	};

	const applyUsage = (report: TaskRuntimeUsageReport) => {
		if (caps.usageReporting === "none") return;
		usage = toUsage(report);
		if (usage) progress.tokens = usage.input + usage.output + usage.cacheWrite;
		if (usage) progress.cost = usage.cost.total;
	};

	const onModel = (display: string, identity?: string) => {
		progress.resolvedModel = display;
		progress.resolvedModelIdentity = identity ?? `${policy.runtimeId}:${display}`;
	};

	const onToolEnd = (event: Extract<TaskRuntimeEvent, { type: "tool_end" }>) => {
		const active = activeTools.get(event.toolCallId);
		activeTools.delete(event.toolCallId);
		const title = oneLineLabel(event.title ?? active?.title ?? "tool", 80);
		progress.toolCount += 1;
		progress.currentTool = undefined;
		progress.currentToolArgs = undefined;
		progress.currentToolStartMs = undefined;
		progress.recentTools.push({
			tool: title,
			args: active?.args ?? "",
			...(event.isError ? { isError: true } : {}),
			endMs: Date.now(),
		});
		if (progress.recentTools.length > RECENT_TOOLS_MAX) progress.recentTools.shift();
		try {
			request.onToolResult?.({
				tool: title,
				text: oneLineLabel(event.output ?? "", 4_000),
				isError: event.isError === true || event.status === "failed",
			});
		} catch (error) {
			logger.debug("External runtime tool-result sink failed", {
				agentId: id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};

	const emit = (event: TaskRuntimeEvent) => {
		switch (event.type) {
			case "text": {
				if (outputTruncatedForEvents) break;
				const text = event.text.slice(0, EVENT_TEXT_MAX_BYTES);
				outputBuffer += text;
				outputBytes += Buffer.byteLength(text);
				if (outputBytes > MAX_OUTPUT_BYTES) {
					outputBuffer = outputBuffer.slice(0, MAX_OUTPUT_BYTES);
					outputTruncatedForEvents = true;
				}
				recentTailText = (recentTailText + text).slice(-RECENT_OUTPUT_MAX_BYTES);
				break;
			}
			case "thinking":
				progress.lastIntent = oneLineLabel(event.text, 200);
				break;
			case "tool_start": {
				const title = oneLineLabel(event.title ?? event.kind ?? "tool", 80);
				const args = oneLineLabel(event.input ?? "", 200);
				activeTools.set(event.toolCallId, { title, args });
				progress.currentTool = title;
				progress.currentToolArgs = args;
				progress.currentToolStartMs = Date.now();
				break;
			}
			case "tool_update": {
				const active = activeTools.get(event.toolCallId);
				if (event.title) {
					activeTools.set(event.toolCallId, { title: oneLineLabel(event.title, 80), args: active?.args ?? "" });
				}
				break;
			}
			case "tool_end":
				onToolEnd(event);
				break;
			case "stage":
				progress.stage = oneLineLabel(event.label, 80);
				break;
			case "usage":
				applyUsage(event.usage);
				break;
			case "model":
				onModel(event.display, event.identity);
				break;
			case "status":
				statusVersion += 1;
				if (event.status === "idle") {
					if (ref && !disposed) AgentRegistry.global().setStatus(id, "idle", ref);
					scheduleIdleTtl();
				} else {
					markBusy();
				}
				break;
		}
		if (turnSettled) retireIfTerminal();
		publish();
	};

	const host: TaskRuntimeHost = {
		agentId: id,
		agentName: policy.agent.name,
		cwd: request.session.cwd,
		artifactsDir,
		parentAgentId,
		taskDepth,
		runtimeId: policy.runtimeId,
		profileId: policy.runtimeProfile?.id,
		signal: controller.signal,
		emit,
		requestCancel: (reason?: string) => stopRuntime(reason ?? "Cancelled by runtime request"),
		agents: options.agentControl,
	};

	try {
		const currentRoot =
			spawnRootSessionId(request.session) ??
			request.session.getSessionId?.() ??
			request.session.getAgentSession?.()?.instanceKey;
		if (controller.signal.aborted) {
			throw new TaskRuntimeError("cancelled", abortReason ?? "Cancelled before start");
		}
		if (sessionKey !== undefined && currentRoot !== undefined && currentRoot !== sessionKey) {
			throw new TaskRuntimeError("cancelled", "The owning session changed before the external agent started.");
		}
	} catch (error) {
		request.signal?.removeEventListener("abort", onParentAbort);
		policy.runtimeSignal.removeEventListener("abort", onRuntimeRevoked);
		if (timer) clearTimeout(timer);
		releasePendingAdmission?.();
		releasePendingAdmission = undefined;
		throw error;
	}
	try {
		ref = AgentRegistry.global().register({
			id,
			displayName: oneLineLabel(request.identity?.label ?? id, 60),
			kind: "sub",
			parentId: parentAgentId,
			parentSessionKey,
			sessionKey,
			external: true,
			session: null,
			status: "running",
			activity: oneLineLabel(assignment, 120),
			...(sessionKey ? { history: { rootSessionId: sessionKey } } : {}),
		});
	} catch (error) {
		logger.debug("External runtime could not register its agent ref", {
			agentId: id,
			error: error instanceof Error ? error.message : String(error),
		});
	}

	let turn: TaskRuntimeTurnResult | undefined;
	let failure: string | undefined;
	try {
		if (controller.signal.aborted) throw new TaskRuntimeError("cancelled", abortReason ?? "Cancelled before start");
		const runtimeModel = policy.runtimeModel;
		const spawnRequest: TaskRuntimeSpawnRequest = {
			agentId: id,
			agentName: policy.agent.name,
			cwd: request.session.cwd,
			profileId: policy.runtimeProfile?.id,
			options: policy.runtimeProfile?.options ?? {},
			runtimeModel,
			prompt,
			signal: controller.signal,
			host,
		};
		const spawnPromise = runtime.spawn(spawnRequest);
		const spawnAbort = abortRace(controller.signal, 0);
		try {
			const raced = await Promise.race([
				spawnPromise.then(spawned => ({ admitted: true as const, spawned })),
				spawnAbort.promise.then(() => ({ admitted: false as const })),
			]);
			if (!raced.admitted) {
				// The runtime may still hand back a handle after we stopped
				// waiting for it; retire it instead of leaking the remote session.
				void spawnPromise
					.then(late => retireHandle(late, abortReason ?? "Cancelled before start"))
					.catch(error =>
						logger.debug("External runtime spawn rejected after cancellation", {
							agentId: id,
							error: error instanceof Error ? error.message : String(error),
						}),
					);
				throw new TaskRuntimeError("cancelled", abortReason ?? "Cancelled before start");
			}
			if (controller.signal.aborted) {
				void retireHandle(raced.spawned, abortReason ?? "Cancelled before start");
				throw new TaskRuntimeError("cancelled", abortReason ?? "Cancelled before start");
			}
			handle = raced.spawned;
		} finally {
			spawnAbort.dispose();
		}
		publish();
		const deliverNow = async (
			message: { from: string; body: string; replyTo?: string; progress?: boolean },
			mode: "steer" | "aside" | "followUp",
		): Promise<TaskRuntimeAgentDeliveryResult> => {
			if (!handle?.deliverMessage) {
				return {
					outcome: "rejected",
					error: `Runtime "${policy.runtimeId}" does not implement deliverMessage.`,
				};
			}
			if (controller.signal.aborted) {
				return { outcome: "rejected", error: abortReason ?? "Cancelled" };
			}
			const version = statusVersion;
			try {
				const delivery = await handle.deliverMessage(message, mode);
				if (delivery.outcome === "rejected") {
					retireIfTerminal();
					return delivery;
				}
				// A status edge during the hand-off is newer than the receipt:
				// never let acceptance clear its idle reaper or revive a dead handle.
				if (statusVersion !== version) {
					retireIfTerminal();
					return delivery;
				}
				const current = handle?.status;
				if (current === "failed" || current === "cancelled" || current === "disposed") {
					retireIfTerminal();
				} else if (current === "idle" && handle?.isRunning !== true) {
					// Already idle after acceptance: keep (or start) the reaper,
					// rather than pretending the delivery started a new turn.
					if (idleTimer === undefined) {
						if (ref) AgentRegistry.global().setStatus(id, "idle", ref);
						scheduleIdleTtl();
					}
				} else {
					markBusy();
				}
				return delivery;
			} catch (error) {
				retireIfTerminal();
				throw error;
			}
		};
		let deliveryChain = Promise.resolve();
		const enqueueDelivery = (
			message: { from: string; body: string; replyTo?: string; progress?: boolean },
			mode: "steer" | "aside" | "followUp",
		): Promise<TaskRuntimeAgentDeliveryResult> => {
			const result = deliveryChain.then(() => deliverNow(message, mode));
			deliveryChain = result.then(
				() => {},
				() => {},
			);
			return result;
		};
		releaseDeliveryBarrier = (): void => {
			if (deliveryBarrierReleased) return;
			deliveryBarrierReleased = true;
			const pending = pendingDeliveries.splice(0);
			for (const item of pending) {
				void enqueueDelivery(item.message, item.mode).catch(error =>
					logger.debug("External runtime queued delivery failed", {
						agentId: id,
						error: error instanceof Error ? error.message : String(error),
					}),
				);
			}
		};
		releaseLive = registerLiveExternalAgent({
			agentId: id,
			runtimeId: policy.runtimeId,
			parentAgentId,
			sessionKey: ref?.sessionKey,
			ownerSessionKey: parentSessionKey ?? sessionKey,
			refGeneration: ref?.generation,
			handle,
			deliver: async (message, mode) => {
				if (!handle?.deliverMessage) {
					return {
						outcome: "rejected",
						error: `Runtime "${policy.runtimeId}" does not implement deliverMessage.`,
					};
				}
				if (controller.signal.aborted) {
					return { outcome: "rejected", error: abortReason ?? "Cancelled" };
				}
				// The initial artifact write can land after a queued follow-up.
				// Park every non-steer delivery until that write is attempted, so
				// the initial answer cannot overwrite the newer publication.
				if (mode !== "steer" && !deliveryBarrierReleased) {
					pendingDeliveries.push({ message, mode });
					return { outcome: "queued" };
				}
				return enqueueDelivery(message, mode);
			},
			dispose: reason => disposeExternal(reason),
		});
		releasePendingAdmission?.();
		releasePendingAdmission = undefined;
		options.onAdmitted?.();
		const turnPromise = handle.runTurn({ prompt, turn: "initial", signal: controller.signal });
		const turnAbort = abortRace(controller.signal, cancelGraceMs);
		try {
			const raced = await Promise.race([
				turnPromise.then(settled => ({ settled: true as const, result: settled })),
				turnAbort.promise.then(() => ({ settled: false as const })),
			]);
			if (raced.settled) {
				turn = raced.result;
			} else {
				// The runtime ignored cancel, its signal, or both: settle the run
				// now and let disposal close the abandoned turn.
				turn = { outcome: "cancelled", output: "", error: abortReason ?? "Cancelled" };
				void turnPromise.catch(error =>
					logger.debug("External runtime turn rejected after cancellation", {
						agentId: id,
						error: error instanceof Error ? error.message : String(error),
					}),
				);
			}
		} finally {
			turnAbort.dispose();
		}
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
		if (controller.signal.aborted && turn === undefined) {
			turn = { outcome: "cancelled", output: "", error: abortReason ?? failure };
		}
	} finally {
		clearTimeout(timer);
	}
	turnSettled = true;

	// Publish the initial answer before draining parked follow-ups. The adaptor
	// owns each follow-up's artifact update; writing the initial answer after a
	// follow-up would overwrite the newer publication.
	const rawOutput = turn?.output ?? outputBuffer;
	const fullOutput = rawOutput.length > 0 ? rawOutput : outputBuffer;
	let outputPath: string | undefined;
	let outputMeta: { lineCount: number; charCount: number } | undefined;
	if (fullOutput.trim().length > 0) {
		const candidatePath = path.join(artifactsDir, `${id}.md`);
		try {
			await writeArtifact(candidatePath, fullOutput);
			outputPath = candidatePath;
			outputMeta = { lineCount: fullOutput.split("\n").length, charCount: fullOutput.length };
		} catch (writeError) {
			logger.warn("Failed to persist external subagent output artifact", {
				agentId: id,
				path: candidatePath,
				error: writeError instanceof Error ? writeError.message : String(writeError),
			});
		}
	}

	const outcome = turn?.outcome ?? (controller.signal.aborted ? "cancelled" : "failed");
	const aborted = outcome === "cancelled" || (controller.signal.aborted && outcome !== "completed");
	if (!usage && turn?.usage && caps.usageReporting !== "none") {
		usage = toUsage(turn.usage);
		progress.tokens = usage ? usage.input + usage.output + usage.cacheWrite : progress.tokens;
		progress.cost = usage?.cost.total ?? progress.cost;
	}
	if (turn?.resolvedModel) {
		progress.resolvedModel = turn.resolvedModel;
		progress.resolvedModelIdentity = turn.resolvedModelIdentity ?? `${policy.runtimeId}:${turn.resolvedModel}`;
	}
	// The initial artifact attempt is done and usage is captured. Queued
	// non-steer deliveries may now run without letting the initial answer
	// overwrite their newer publication.
	releaseDeliveryBarrier();
	const handleStatus = handle?.status;
	const drainParkedMessages = async (): Promise<boolean> => {
		if (!sessionKey || !handle?.deliverMessage) return false;
		let drained = false;
		const bus = IrcBus.global();
		for (let n = 0; n < 100; n++) {
			const message = bus.take(id, undefined, sessionKey);
			if (!message) break;
			const abort = abortRace(controller.signal, 0);
			try {
				const raced = await Promise.race([
					handle
						.deliverMessage(
							{ from: message.from, body: message.body, replyTo: message.replyTo, progress: message.progress },
							"followUp",
						)
						.then(delivery => ({ delivery })),
					abort.promise.then(() => ({ delivery: undefined })),
				]);
				if (!raced.delivery || raced.delivery.outcome === "rejected") break;
				drained = true;
			} catch (error) {
				logger.debug("External runtime parked-message delivery failed", {
					agentId: id,
					error: error instanceof Error ? error.message : String(error),
				});
				break;
			} finally {
				abort.dispose();
			}
		}
		return drained;
	};
	const keepLive =
		keepAlive &&
		!aborted &&
		!controller.signal.aborted &&
		outcome === "completed" &&
		handle !== undefined &&
		handleStatus !== "failed" &&
		handleStatus !== "cancelled" &&
		handleStatus !== "disposed";
	if (keepLive) {
		// The adaptor may already be running a queued follow-up with no idle
		// edge (its next turn starts directly); only genuine idleness arms the reaper.
		const busy = handleStatus === "running" || handleStatus === "starting" || handle?.isRunning === true;
		if (busy) {
			markBusy();
		} else {
			if (ref) AgentRegistry.global().setStatus(id, "idle", ref);
			scheduleIdleTtl();
		}
		// A `write agent://<id>` that arrived before the handle was registered
		// was parked; hand those same-session messages to the live runtime now.
		if (await drainParkedMessages()) markBusy();
	} else {
		// A completed result earned while the parent cancelled is preserved, but
		// a dead lifetime must never leave a retained live handle behind.
		void disposeExternal(
			aborted ? (turn?.error ?? abortReason) : controller.signal.aborted ? abortReason : undefined,
		);
	}

	const exitCode = aborted ? 1 : outcome === "failed" ? 1 : 0;
	const error =
		outcome === "failed"
			? (turn?.error ?? failure ?? turn?.stopReason ?? `Runtime "${policy.runtimeId}" failed`)
			: aborted
				? (turn?.error ?? abortReason ?? "Cancelled")
				: undefined;
	const { content: truncatedOutput, truncated: wasTruncated } = truncateTail(fullOutput, {
		maxBytes: MAX_OUTPUT_BYTES,
		maxLines: MAX_OUTPUT_LINES,
	});
	const truncated = wasTruncated === true;

	const structuredOutput = postHocStructuredOutput(policy, fullOutput, exitCode, error);
	if (structuredOutput?.status === "invalid" && policy.schema.mode === "strict" && exitCode === 0) {
		// A strict schema failure is a failed turn, exactly as a rejected yield would be.
		void disposeExternal("Structured output validation failed");
		return finalizeResult({
			...options,
			id,
			prompt,
			assignment,
			progress,
			usage,
			exitCode: 1,
			error: structuredOutput.error ?? "Structured output validation failed",
			aborted,
			abortReason: undefined,
			output: truncatedOutput,
			truncated,
			structuredOutput,
			outputPath,
			outputMeta,
			ref,
			handle,
			keepLive: false,
			contextTokens: turn?.contextTokens,
			contextWindow: turn?.contextWindow,
			requests: turn?.requests,
			startedAt,
		});
	}

	return finalizeResult({
		...options,
		id,
		prompt,
		assignment,
		progress,
		usage,
		exitCode,
		error,
		aborted,
		abortReason: aborted ? (turn?.error ?? abortReason) : undefined,
		output: truncatedOutput,
		truncated,
		structuredOutput,
		outputPath,
		outputMeta,
		ref,
		handle,
		keepLive,
		contextTokens: turn?.contextTokens,
		contextWindow: turn?.contextWindow,
		requests: turn?.requests,
		startedAt,
	});
}

interface FinalizeExternalArgs extends ExternalRuntimeRunOptions {
	readonly id: string;
	readonly prompt: string;
	readonly assignment: string;
	readonly progress: AgentProgress;
	readonly usage?: Usage;
	readonly exitCode: number;
	readonly error?: string;
	readonly aborted: boolean;
	readonly abortReason?: string;
	readonly output: string;
	readonly truncated: boolean;
	readonly structuredOutput?: StructuredSubagentOutput;
	readonly outputPath?: string;
	readonly outputMeta?: { lineCount: number; charCount: number };
	readonly ref?: AgentRef;
	readonly handle?: TaskRuntimeHandle;
	readonly keepLive: boolean;
	readonly contextTokens?: number;
	readonly contextWindow?: number;
	readonly requests?: number;
	readonly startedAt: number;
}

function finalizeResult(args: FinalizeExternalArgs): SingleResult {
	const { policy, progress } = args;
	progress.status = args.aborted ? "aborted" : args.exitCode === 0 ? "completed" : "failed";
	progress.durationMs = Date.now() - args.startedAt;
	args.request.onProgress?.({
		...progress,
		recentOutput: progress.recentOutput.slice(),
		recentTools: progress.recentTools.slice(),
	});
	if (!args.keepLive && args.ref) {
		// One-shot external runs are not parked, revived, or messageable afterwards.
		AgentRegistry.global().unregister(args.id, args.ref);
	}
	const resolvedModel = args.handle?.getResolvedModel?.()?.display ?? progress.resolvedModel ?? policy.runtimeModel;
	const resolvedModelIdentity = args.handle?.getResolvedModel?.()?.identity ?? progress.resolvedModelIdentity;
	const tokens = args.usage ? args.usage.input + args.usage.output + args.usage.cacheWrite : 0;
	return {
		index: args.request.index ?? 0,
		id: args.id,
		agent: policy.agent.name,
		agentSource: policy.agent.source,
		task: args.prompt,
		assignment: args.assignment,
		description: args.request.identity?.label,
		lastIntent: progress.lastIntent,
		exitCode: args.exitCode,
		output: args.output,
		stderr: args.error ?? "",
		truncated: args.truncated,
		...(args.structuredOutput ? { structuredOutput: args.structuredOutput } : {}),
		durationMs: progress.durationMs,
		tokens,
		requests: args.requests ?? progress.requests,
		...(args.contextTokens !== undefined ? { contextTokens: args.contextTokens } : {}),
		...(args.contextWindow !== undefined ? { contextWindow: args.contextWindow } : {}),
		...(resolvedModel ? { resolvedModel } : {}),
		...(resolvedModelIdentity ? { resolvedModelIdentity } : {}),
		error: args.exitCode !== 0 ? args.error : undefined,
		aborted: args.aborted,
		...(args.abortReason ? { abortReason: args.abortReason } : {}),
		...(args.usage ? { usage: args.usage } : {}),
		...(args.outputPath ? { outputPath: args.outputPath } : {}),
		...(args.outputMeta ? { outputMeta: args.outputMeta } : {}),
	};
}
