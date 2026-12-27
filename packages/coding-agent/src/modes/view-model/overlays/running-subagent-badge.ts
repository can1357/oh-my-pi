import type { SymbolSet } from "@oh-my-pi/pi-tui/theme/contract";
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

/** Text, or an icon Tern draws. */
export type WorkPart = string | { readonly icon: "users" | "job" };

/** Running work as a row draws it, icons for the nouns, and in words for a label, tooltip or plain-text reader. */
export interface WorkText {
	readonly shown: string;
	readonly words: string;
	/** `shown` for Tern, which draws the pills' own icons in place of the theme's symbols. */
	readonly drawn: readonly WorkPart[];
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
	symbols: SymbolSet,
): WorkText | undefined {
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
	const work = { agents: agents.size, jobs: plain.size };
	const shown = describeRunningWork(work, symbols);
	const words = describeRunningWork(work);
	if (shown === undefined || words === undefined) return undefined;
	const others = countRunningWork(
		[...agentIds].filter(id => !agents.has(id)),
		(jobs?.running ?? []).filter(job => (job.agentId === undefined ? !plain.has(job.id) : !agents.has(job.agentId))),
	);
	const more = others.agents + others.jobs;
	const rest = more > 0 ? ` · ${more} more running` : "";
	const drawn: WorkPart[] = [];
	if (work.agents > 0) drawn.push({ icon: "users" }, `${work.agents}${work.jobs > 0 ? ", " : rest}`);
	if (work.jobs > 0) drawn.push({ icon: "job" }, `${work.jobs}${rest}`);
	return { shown: shown + rest, words: words + rest, drawn };
}

/** `1 job running`, `2 agents running`: what names a counter drawn as an icon and a number. */
export function runningLabel(count: number, noun: "agent" | "job"): string {
	return `${formatCount(noun, count)} running`;
}

/** `noun`'s icon and count, or words when `symbols` is not given or a theme blanks the icon. */
export function workCount(noun: "agent" | "job", count: number, symbols: SymbolSet | undefined): string {
	const icon = symbols?.symbol(noun === "agent" ? "icon.agents" : "icon.job");
	return icon ? `${icon} ${count}` : formatCount(noun, count);
}

/**
 * `3 agents and 6 jobs`, `1 job`; undefined when nothing runs. With `symbols` each noun is its icon
 * before the count (`AG 3, bg 6` in the ASCII set).
 */
export function describeRunningWork({ agents, jobs }: RunningWork, symbols?: SymbolSet): string | undefined {
	if (agents === 0) return jobs === 0 ? undefined : workCount("job", jobs, symbols);
	const running = workCount("agent", agents, symbols);
	return jobs === 0 ? running : `${running}${symbols ? ", " : " and "}${workCount("job", jobs, symbols)}`;
}
