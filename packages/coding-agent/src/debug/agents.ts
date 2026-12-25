/**
 * Every agent of this process as the debug tools report it: the registry's
 * facts plus, for a live session, its latest provider request and raw SSE
 * capture. Main, every subagent at any depth, and advisors all register in
 * the process-wide {@link AgentRegistry}; a worker-homed session is read
 * through main's mirror of it.
 *
 * `/debug request` follows {@link liveAgents}; report bundles (`/debug dump`,
 * `omp debug report`) write `agents.md` and `raw-sse/<id>.txt` from
 * {@link snapshotAgents}.
 */
import { withTimeout } from "@oh-my-pi/pi-utils";
import type { AgentStatus } from "../registry/agent-hub-types";
import { type AgentKind, type AgentRef, AgentRegistry, type AgentRegistryApi } from "../registry/agent-registry";
import { type AgentViewSession, isAgentViewSession } from "../session/agent-session-handle";
import { requestDiagnostics } from "../ui/transcript/messages/request-line";

/** How long one session's transcript flush or raw SSE read may take before the snapshot reports it as unreadable. */
export const AGENT_READ_TIMEOUT_MS = 5_000;

/** A registered agent with a session this thread can read: a local one, or main's mirror of a worker-homed one. */
export interface LiveAgent {
	readonly ref: AgentRef;
	readonly session: AgentViewSession;
}

/** Live agents of `registry`, in registration order (the main session first). */
export function liveAgents(registry: AgentRegistryApi = AgentRegistry.global()): LiveAgent[] {
	const agents: LiveAgent[] = [];
	for (const ref of registry.list()) {
		if (ref.session && isAgentViewSession(ref.session)) agents.push({ ref, session: ref.session });
	}
	return agents;
}

/** One agent in a report bundle. */
export interface AgentDebugSnapshot {
	readonly id: string;
	readonly displayName: string;
	readonly kind: AgentKind;
	readonly parentId: string | undefined;
	readonly status: AgentStatus;
	readonly sessionFile: string | null;
	readonly createdAt: number;
	readonly lastActivity: number;
	readonly activity: string | undefined;
	/** `provider/model` of a live session. */
	readonly model: string | undefined;
	readonly thinkingLevel: string | undefined;
	/** The latest provider request's facts, as `/debug request` shows them; undefined before the first. */
	readonly request: string | undefined;
	/** The captured raw provider stream; undefined when nothing was captured. */
	readonly rawSse: string | undefined;
	/** Why a live session's transcript or capture could not be read (its worker hung or died). */
	readonly error: string | undefined;
}

/**
 * Snapshot every registered agent. Each live session's transcript is flushed
 * first (a worker-homed one buffers it there), so the bundle's transcripts are
 * current; a read that fails or outlasts `readTimeoutMs` is recorded in
 * {@link AgentDebugSnapshot.error} instead of holding up the report.
 */
export async function snapshotAgents(
	registry: AgentRegistryApi = AgentRegistry.global(),
	readTimeoutMs = AGENT_READ_TIMEOUT_MS,
): Promise<AgentDebugSnapshot[]> {
	return Promise.all(
		registry.list().map(async (ref): Promise<AgentDebugSnapshot> => {
			const base = {
				id: ref.id,
				displayName: ref.displayName,
				kind: ref.kind,
				parentId: ref.parentId,
				status: ref.status,
				sessionFile: ref.sessionFile,
				createdAt: ref.createdAt,
				lastActivity: ref.lastActivity,
				activity: ref.activity,
			};
			const session = ref.session && isAgentViewSession(ref.session) ? ref.session : undefined;
			if (!session) {
				return {
					...base,
					model: undefined,
					thinkingLevel: undefined,
					request: undefined,
					rawSse: undefined,
					error: undefined,
				};
			}
			const trace = session.requests.last;
			let rawSse: string | undefined;
			let error: string | undefined;
			try {
				const timeout = `no answer within ${readTimeoutMs} ms`;
				await withTimeout(session.sessionManager.flush(), readTimeoutMs, `transcript flush: ${timeout}`);
				const text = await withTimeout(session.rawSseText(), readTimeoutMs, `raw SSE read: ${timeout}`);
				rawSse = text.trim().length > 0 ? text : undefined;
			} catch (err) {
				error = err instanceof Error ? err.message : String(err);
			}
			return {
				...base,
				model: session.model ? `${session.model.provider}/${session.model.id}` : undefined,
				thinkingLevel: session.thinkingLevel,
				request: trace ? requestDiagnostics(trace) : undefined,
				rawSse,
				error,
			};
		}),
	);
}

/** `agents.md`: one section per agent with its registry facts and latest request. */
export function formatAgentSnapshots(agents: readonly AgentDebugSnapshot[]): string {
	const sections = agents.map(agent => {
		const lines = [`## ${agent.id}${agent.displayName === agent.id ? "" : ` (${agent.displayName})`}`, ""];
		const fact = (label: string, value: string | undefined | null): void => {
			if (value) lines.push(`- ${label}: ${value}`);
		};
		fact("kind", agent.kind);
		fact("status", agent.status);
		fact("parent", agent.parentId);
		fact("model", agent.model);
		fact("thinking", agent.thinkingLevel);
		fact("activity", agent.activity);
		fact("created", new Date(agent.createdAt).toISOString());
		fact("last activity", new Date(agent.lastActivity).toISOString());
		fact("session", agent.sessionFile);
		fact("raw SSE", agent.rawSse === undefined ? undefined : `raw-sse/${rawSseFileName(agent.id)}`);
		fact("unreadable", agent.error);
		if (agent.request) lines.push("", "Latest request:", "", "```", agent.request, "```");
		return lines.join("\n");
	});
	return `# Agents\n\n${sections.join("\n\n")}\n`;
}

/** File name of `id`'s raw SSE capture under `raw-sse/` in a report bundle. */
export function rawSseFileName(id: string): string {
	return `${id.replace(/[^\w.-]/g, "_")}.txt`;
}
