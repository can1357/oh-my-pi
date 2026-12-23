import { pluralize } from "@oh-my-pi/pi-utils";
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

/** `1 agent`, `6 jobs`. */
export function countOf(count: number, noun: "agent" | "job"): string {
	return `${count} ${pluralize(noun, count)}`;
}

/** `3 agents and 6 jobs`, `1 job`; undefined when nothing runs. */
export function describeRunningWork({ agents, jobs }: RunningWork): string | undefined {
	if (agents === 0) return jobs === 0 ? undefined : countOf(jobs, "job");
	return jobs === 0 ? countOf(agents, "agent") : `${countOf(agents, "agent")} and ${countOf(jobs, "job")}`;
}
