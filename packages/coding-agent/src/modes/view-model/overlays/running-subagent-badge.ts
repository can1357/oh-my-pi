import { formatCount } from "@oh-my-pi/pi-utils";
import { type AgentHubRegistry, MAIN_AGENT_ID } from "../../../registry/agent-hub-types";

export interface RunningSubagentRegistrySource<T extends AgentHubRegistry = AgentHubRegistry> {
	agentRegistry: T;
}

export function getRunningSubagentBadgeRegistry<T extends AgentHubRegistry>(
	collabGuest: RunningSubagentRegistrySource<T> | undefined,
	localRegistry: T,
): T {
	return collabGuest?.agentRegistry ?? localRegistry;
}

export function getRunningSubagentBadgeAgentIds(registry: AgentHubRegistry): string[] {
	return registry
		.list()
		.filter(ref => ref.kind === "sub" && ref.status === "running")
		.map(ref => ref.id);
}

/**
 * Agents the Agent Hub roster can show (every registry ref but the main
 * session), whatever their status: finished, parked and killed subagents
 * stay inspectable after the last one stops running.
 */
export function getInspectableSubagentCount(registry: AgentHubRegistry): number {
	let count = 0;
	for (const ref of registry.list()) if (ref.id !== MAIN_AGENT_ID) count++;
	return count;
}

/** Running agents and background jobs as every counter shows them: a job that runs an agent is that agent. */
export interface RunningWork {
	readonly agents: number;
	readonly jobs: number;
}

/** A job as a session lists it. */
interface ListedJob {
	readonly id: string;
	readonly agentId?: string;
}

/** Count `agentIds` (running agents) and the running `jobs`; a queued job's agent counts before it registers. */
export function countRunningWork(
	agentIds: Iterable<string>,
	jobs: readonly { readonly agentId?: string }[],
): RunningWork {
	const agents = new Set(agentIds);
	let plain = 0;
	for (const job of jobs) {
		if (job.agentId === undefined) plain++;
		else agents.add(job.agentId);
	}
	return { agents: agents.size, jobs: plain };
}

/**
 * What a paused run waits for, `1 job`, and what else runs without holding it: `1 job · 1 more running`.
 * `jobs` are the listed jobs, settled ones whose result is still to come included; undefined when it waits
 * for none of them.
 */
export function describeAwaitedWork(
	awaited: { readonly jobs: readonly string[]; readonly agents: readonly string[] },
	agentIds: Iterable<string>,
	jobs: { readonly running: readonly ListedJob[]; readonly recent: readonly ListedJob[] } | null | undefined,
): string | undefined {
	const agentOf = new Map<string, string | undefined>();
	for (const job of jobs?.recent ?? []) agentOf.set(job.id, job.agentId);
	for (const job of jobs?.running ?? []) agentOf.set(job.id, job.agentId);
	const agents = new Set(awaited.agents);
	const plain = new Set<string>();
	for (const id of awaited.jobs) {
		const agent = agentOf.get(id);
		if (agent === undefined) plain.add(id);
		else agents.add(agent);
	}
	const described = describeRunningWork({ agents: agents.size, jobs: plain.size });
	if (described === undefined) return undefined;
	const others = countRunningWork(
		[...agentIds].filter(id => !agents.has(id)),
		(jobs?.running ?? []).filter(job => (job.agentId === undefined ? !plain.has(job.id) : !agents.has(job.agentId))),
	);
	const more = others.agents + others.jobs;
	return more > 0 ? `${described} · ${more} more running` : described;
}

/** `3 agents and 6 jobs`, `1 job`; undefined when nothing runs. */
export function describeRunningWork({ agents, jobs }: RunningWork): string | undefined {
	if (agents === 0) return jobs === 0 ? undefined : formatCount("job", jobs);
	return jobs === 0 ? formatCount("agent", agents) : `${formatCount("agent", agents)} and ${formatCount("job", jobs)}`;
}
