/**
 * Core authorization for the agent-control plane.
 *
 * The adaptor maps these semantic operations onto its own transport and its
 * own names. Core never knows those names: it authorizes operations against
 * the live task tree at every invocation, so hiding or renaming a tool can
 * never widen what a remote agent may do.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { AGENT_KILL_LABEL } from "../../session/messages";
import { cancelAgentRegistration } from "../../async/job-control";
import type { ToolSession } from "../../tools";
import { AgentRegistry } from "../../registry/agent-registry";
import { getLiveExternalAgent } from "./live-handles";
import { spawnRootSessionId } from "../root-session";
import { IrcBus } from "../../irc/bus";
import {
	type TaskRuntimeAgentCancelRequest,
	type TaskRuntimeAgentCancelResult,
	type TaskRuntimeAgentControl,
	type TaskRuntimeAgentControlGrant,
	type TaskRuntimeAgentSendRequest,
	type TaskRuntimeAgentSummary,
	type TaskRuntimeAgentTaskRequest,
	type TaskRuntimeAgentWaitRequest,
	type TaskRuntimeAgentWaitResult,
	TaskRuntimeError,
} from "./types";

/** Absolute task-depth cap: an external agent at this depth cannot spawn, and its grant advertises the same cap. */
export const AGENT_CONTROL_MAX_DEPTH = 4;
/** Default `wait` timeout when the adaptor omits one. */
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_WAIT_TIMEOUT_MS = 300_000;

export interface ExternalAgentControlServices {
	readonly session: ToolSession;
	readonly selfId: string;
	/** OMP agent that spawned this external runtime; the scope root. */
	readonly parentAgentId: string;
	/** Absolute task depth of this external agent (its spawner's depth + 1). */
	readonly selfDepth: number;
	readonly runtimeId: string;
	/** Top-level session tree this control plane belongs to. */
	readonly sessionKey?: string;
	readonly signal: AbortSignal;
	/**
	 * Spawn a native OMP agent. The provided callback owns agent-definition
	 * lookup, cycle detection, and the actual `runStructuredSubagent` dispatch.
	 */
	spawnNativeAgent(request: TaskRuntimeAgentTaskRequest): Promise<{ readonly id: string; readonly agent: string }>;
}

interface ScopeTree {
	readonly ids: ReadonlySet<string>;
	readonly depthOf: (id: string) => number;
	/** The scope root exists under a different session key; every operation fails closed. */
	readonly closed?: boolean;
}

/** Build the task tree rooted at `rootId` (parent/child links), plus the caller itself. */
function scopeTree(rootId: string, selfId: string, sessionKey?: string): ScopeTree {
	const refs = AgentRegistry.global().list();
	// Session ownership filters the global registry first; ancestry then keeps
	// the grant rooted at this spawner. A nested external agent must not see a
	// sibling subtree that merely shares the same top-level session.
	const rootRef = refs.find(ref => ref.id === rootId);
	if (sessionKey !== undefined && rootRef && rootRef.sessionKey !== sessionKey) {
		// Never synthesize access to another session's root: v1 isolates or
		// rejects cross-session control rather than redesigning global ids.
		return { ids: new Set(), depthOf: () => Number.POSITIVE_INFINITY, closed: true };
	}
	const scoped =
		sessionKey === undefined ? refs : refs.filter(ref => ref.sessionKey === sessionKey || ref.id === selfId);
	const children = new Map<string, string[]>();
	for (const ref of scoped) {
		if (!ref.parentId) continue;
		const list = children.get(ref.parentId);
		if (list) list.push(ref.id);
		else children.set(ref.parentId, [ref.id]);
	}
	const ids = new Set<string>();
	const depth = new Map<string, number>();
	const visit = (id: string, level: number) => {
		if (ids.has(id)) return;
		ids.add(id);
		depth.set(id, level);
		for (const child of children.get(id) ?? []) visit(child, level + 1);
	};
	visit(rootId, 0);
	// The external runtime is normally a child of the root; tolerate a ref that
	// has not been registered yet while still keeping the caller in scope.
	if (!ids.has(selfId)) {
		ids.add(selfId);
		depth.set(selfId, 1);
	}
	return { ids, depthOf: id => depth.get(id) ?? Number.POSITIVE_INFINITY };
}

/**
 * Build the scoped control plane for one live external runtime.
 *
 * Every operation re-reads the registry tree, so a cancelled or removed
 * agent leaves scope immediately.
 */
export function createExternalAgentControl(services: ExternalAgentControlServices): TaskRuntimeAgentControl {
	const { session, selfId, parentAgentId, selfDepth, sessionKey, signal } = services;

	const assertLive = (): void => {
		if (signal.aborted) {
			throw new TaskRuntimeError(
				"cancelled",
				`External agent "${selfId}" is no longer live; agent-control operations are closed.`,
			);
		}
		const currentRoot =
			spawnRootSessionId(session) ?? session.getSessionId?.() ?? session.getAgentSession?.()?.instanceKey;
		if (sessionKey !== undefined && currentRoot !== undefined && currentRoot !== sessionKey) {
			throw new TaskRuntimeError(
				"cancelled",
				`External agent "${selfId}" belongs to a previous session and cannot control the current one.`,
			);
		}
	};
	const tree = () => scopeTree(parentAgentId, selfId, sessionKey);
	const assertScopeOpen = (): ScopeTree => {
		const current = tree();
		if (current.closed) {
			throw new TaskRuntimeError(
				"preflight",
				`Control plane for "${selfId}" is closed: its scope root "${parentAgentId}" belongs to another session.`,
			);
		}
		return current;
	};
	/** Settle `work` only while this control plane is live; abort wins over late admission. */
	const raceLive = <T>(work: Promise<T>): Promise<T> => {
		if (signal.aborted) {
			work.catch(() => {});
			return Promise.reject(
				new TaskRuntimeError("cancelled", `External agent "${selfId}" was cancelled before admission.`),
			);
		}
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const onAbort = () => {
			reject(new TaskRuntimeError("cancelled", `External agent "${selfId}" was cancelled before admission.`));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		work.then(
			value => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			error => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
		return promise;
	};
	const assertInScope = (agentId: string): void => {
		if (agentId === selfId) {
			assertScopeOpen();
			return;
		}
		if (!assertScopeOpen().ids.has(agentId)) {
			throw new TaskRuntimeError(
				"preflight",
				`Agent "${agentId}" is outside this external runtime's task tree (scope root "${parentAgentId}").`,
			);
		}
	};
	const summarize = (agentId: string): TaskRuntimeAgentSummary | undefined => {
		const ref = AgentRegistry.global().get(agentId);
		if (!ref || ref.kind === "advisor") return undefined;
		return {
			id: ref.id,
			...(ref.history?.agent ? { agent: ref.history.agent } : {}),
			status: ref.status as TaskRuntimeAgentSummary["status"],
			running:
				getLiveExternalAgent(ref.id, { sessionKey: ref.sessionKey, refGeneration: ref.generation })?.handle
					.isRunning ?? AgentRegistry.global().isRunning(ref),
			...(ref.parentId ? { parentId: ref.parentId } : {}),
			...(ref.activity ? { activity: ref.activity } : {}),
		};
	};

	const grant = (): TaskRuntimeAgentControlGrant => {
		const current = tree();
		return {
			version: 1,
			operations: current.closed ? [] : ["list", "task", "send", "wait", "cancel", "status"],
			scope: {
				rootAgentId: parentAgentId,
				visibility: "task-tree",
				maxDepth: current.closed ? 0 : AGENT_CONTROL_MAX_DEPTH,
				...(sessionKey ? { sessionKey } : {}),
			},
		};
	};

	return {
		grant,
		async list() {
			assertLive();
			const allowed = assertScopeOpen().ids;
			const rows: TaskRuntimeAgentSummary[] = [];
			for (const ref of AgentRegistry.global().list()) {
				if (!allowed.has(ref.id) || ref.kind === "advisor") continue;
				const row = summarize(ref.id);
				if (row) rows.push(row);
			}
			return rows;
		},
		async task(request: TaskRuntimeAgentTaskRequest) {
			assertLive();
			assertScopeOpen();
			const agent = request.agent?.trim();
			const task = request.task?.trim();
			if (!agent) throw new TaskRuntimeError("preflight", "agent_task requires a non-empty agent name.");
			if (!task) throw new TaskRuntimeError("preflight", "agent_task requires a non-empty task.");
			if (selfDepth >= AGENT_CONTROL_MAX_DEPTH) {
				throw new TaskRuntimeError(
					"preflight",
					`agent_task depth limit reached (${AGENT_CONTROL_MAX_DEPTH}, absolute); refusing to extend the external task tree below depth ${selfDepth}.`,
				);
			}
			const spawned = await raceLive(services.spawnNativeAgent({ ...request, agent, task }));
			assertLive();
			return { id: spawned.id, agent: spawned.agent, status: "spawned" as const };
		},
		async send(request: TaskRuntimeAgentSendRequest) {
			const target = request.agentId?.trim();
			const body = request.message?.trim();
			const mode = request.mode;
			if (!target) return { outcome: "rejected", error: "agent_send requires an agentId." };
			if (!body) return { outcome: "rejected", error: "agent_send requires a non-empty message." };
			if (mode !== undefined && mode !== "steer" && mode !== "aside" && mode !== "followUp") {
				return {
					outcome: "rejected",
					error: 'agent_send mode must be "steer", "aside", or "followUp".',
				};
			}
			try {
				assertLive();
				assertInScope(target);
				if (target === selfId) return { outcome: "rejected", error: "Cannot message yourself." };
				const receipt = await IrcBus.global().send({
					from: selfId,
					to: target,
					body,
					...(sessionKey ? { callerSessionKey: sessionKey } : {}),
					...(mode ? { deliveryMode: mode } : {}),
				});
				return receipt.outcome === "failed"
					? { outcome: "rejected", error: receipt.error }
					: { outcome: "injected" };
			} catch (error) {
				return { outcome: "rejected", error: error instanceof Error ? error.message : String(error) };
			}
		},
		async wait(request: TaskRuntimeAgentWaitRequest = {}): Promise<TaskRuntimeAgentWaitResult> {
			assertLive();
			assertScopeOpen();
			const requested = request.agentId?.trim();
			if (requested && requested !== selfId) {
				throw new TaskRuntimeError(
					"preflight",
					`agent_wait reads only the calling agent's own mailbox (${selfId}); "${requested}" is another agent's mail.`,
				);
			}
			const timeoutMs = Math.min(
				MAX_WAIT_TIMEOUT_MS,
				Math.max(0, Math.trunc(request.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)),
			);
			const from = request.from?.trim();
			if (from) assertInScope(from);
			// Scope every accepted sender live at delivery, not by a call-time
			// snapshot: newly admitted descendants match, removed senders do not.
			const message = await IrcBus.global().wait(
				selfId,
				{
					directOnly: true,
					...(from ? { from } : {}),
					senderScope: { rootAgentId: parentAgentId, selfId, ...(sessionKey ? { sessionKey } : {}) },
				},
				timeoutMs,
				signal,
			);
			return message
				? { message: { from: message.from, body: message.body, ts: message.ts }, timedOut: false }
				: { timedOut: true };
		},
		async cancel(request: TaskRuntimeAgentCancelRequest): Promise<TaskRuntimeAgentCancelResult> {
			assertLive();
			const target = request.agentId?.trim();
			if (!target) throw new TaskRuntimeError("preflight", "agent_cancel requires an agentId.");
			assertInScope(target);
			if (target === selfId) throw new TaskRuntimeError("preflight", "Cannot cancel yourself.");
			const reason = request.reason?.trim().slice(0, 200);
			if (reason) logger.debug("agent_cancel requested with a diagnostic reason", { target, reason });
			const outcome = await cancelAgentRegistration(session, selfId, target, AGENT_KILL_LABEL, sessionKey);
			return reason ? { ...outcome, message: `${outcome.message} Reason: ${reason}` } : outcome;
		},
		async status(request: { agentId: string }) {
			assertLive();
			const target = request.agentId?.trim();
			if (!target) throw new TaskRuntimeError("preflight", "agent_status requires an agentId.");
			assertInScope(target);
			return summarize(target);
		},
	};
}
