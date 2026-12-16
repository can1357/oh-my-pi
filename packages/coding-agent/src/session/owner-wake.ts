/**
 * The part of an agent's wake sources (`AgentSession.wakeSources`) that lives in
 * the root's job manager and agent registry, read in one pass.
 *
 * A worker-homed session holds proxies of both: reading them piecemeal costs a
 * synchronous round trip to main per query, per job and per child. Main serves
 * {@link computeOwnerWake} over the job-manager link instead
 * (`RemoteAsyncJobManager.ownerWake`), so a worker pays one round trip per read.
 */
import { type AsyncJobManagerApi, holdsOwnerRun } from "../async/job-manager";
import type { AgentRegistryApi } from "../registry/agent-registry";
import { RemoteAgentRegistry } from "../thread/services/agents-remote";
import { RemoteAsyncJobManager } from "../thread/services/async-jobs-remote";

/** Main-derived wake inputs of one agent; plain data so it crosses the worker link as is. */
export interface OwnerWake {
	/**
	 * Owned running jobs that hold the owner's run with delivery not suppressed, then
	 * jobs whose completion is still pending delivery; each once.
	 */
	readonly jobs: readonly string[];
	/** Whether a job in {@link jobs} can settle before the owner acts: no agent running it blocks on the owner. */
	readonly jobsWake: boolean;
	/**
	 * Running `sub` children that can message the owner: neither a `/tan` clone nor blocked
	 * on the owner. Empty without a registry or agent id.
	 */
	readonly agents: readonly string[];
}

/** A known answer, or which owner-side sources can still wake the session. */
export type PendingWake = boolean | "jobs" | "jobs-or-agents";

/** Evaluate a pending-wake decision over the owner-side sources that the session allows. */
export function hasOwnerWake(wake: OwnerWake, sources: "jobs" | "jobs-or-agents"): boolean {
	return wake.jobsWake || (sources === "jobs-or-agents" && wake.agents.length > 0);
}

const NO_WAKE: OwnerWake = { jobs: [], jobsWake: false, agents: [] };

/**
 * Read {@link OwnerWake} for `agentId` (unowned jobs manager-wide without one) from a
 * manager and registry local to the calling thread.
 */
export function computeOwnerWake(
	manager: AsyncJobManagerApi | undefined,
	registry: AgentRegistryApi | undefined,
	agentId: string | undefined,
): OwnerWake {
	const jobs = new Set<string>();
	// Clones running a `/tan`: neither the job nor its agent resumes this run.
	let tangents: Set<string> | undefined;
	if (manager) {
		const ownerFilter = agentId ? { ownerId: agentId } : undefined;
		for (const job of manager.getRunningJobs(ownerFilter)) {
			if (job.request !== undefined && job.agentId !== undefined) (tangents ??= new Set()).add(job.agentId);
			if (holdsOwnerRun(job) && job.deliver !== "idle" && !manager.isDeliverySuppressed(job.id)) jobs.add(job.id);
		}
		for (const jobId of manager.getDeliveryState(ownerFilter, true).pendingJobIds) jobs.add(jobId);
	}
	const agents: string[] = [];
	if (registry && agentId) {
		for (const ref of registry.list()) {
			if (ref.parentId !== agentId || ref.kind !== "sub" || !registry.isRunning(ref)) continue;
			if (tangents?.has(ref.id) || registry.awaits.blocksOn(ref.id, agentId, 0)) continue;
			agents.push(ref.id);
		}
	}
	if (jobs.size === 0 && agents.length === 0) return NO_WAKE;
	let jobsWake = false;
	for (const id of jobs) {
		const jobAgent = manager?.getJob(id)?.agentId;
		if (!jobAgent || !registry || !agentId || !registry.awaits.blocksOn(jobAgent, agentId, 0)) {
			jobsWake = true;
			break;
		}
	}
	return { jobs: [...jobs], jobsWake, agents };
}

/**
 * Whether {@link OwnerWake} is served by main in one round trip: the manager is main's
 * (proxied), and so is the registry, which main then reads as its own.
 */
export function readsOwnerWakeOnMain(
	manager: AsyncJobManagerApi | undefined,
	registry: AgentRegistryApi | undefined,
): manager is RemoteAsyncJobManager {
	return manager instanceof RemoteAsyncJobManager && (!registry || registry instanceof RemoteAgentRegistry);
}
