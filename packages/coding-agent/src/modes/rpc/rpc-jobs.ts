/**
 * RPC projection of the background jobs `/jobs` reads: the session's own and its subagents', running first,
 * then the newest settled ones, as one flat list, plus the agent lineage that nests them.
 */
import type { AgentSession } from "../../session/agent-session";
import type { AsyncJobSnapshotItem } from "../../session/agent-session-types";
import type { RpcAsyncJob, RpcAsyncJobsResult, RpcAsyncJobsUpdateFrame } from "./rpc-types";

const ASYNC_JOBS_UPDATE_INTERVAL_MS = 250;

/** Named field by field: a field the snapshot item gains later stays off the wire until it is added here and in the wire schema. */
function toRpcAsyncJob(item: AsyncJobSnapshotItem, now: number): RpcAsyncJob {
	return {
		id: item.id,
		type: item.type,
		status: item.status,
		label: item.label,
		intent: item.intent,
		command: item.command,
		caption: item.caption,
		ownerId: item.ownerId,
		agentId: item.agentId,
		stage: item.stage,
		completionPercent: item.completionPercent,
		startTime: item.startTime,
		endTime: item.endTime,
		elapsedMs: Math.max(0, (item.endTime ?? now) - item.startTime),
	};
}

/**
 * The rows `/jobs` reads (`AgentSession.getAsyncJobTree`): running first, then the 10 newest settled ones; none when the
 * session has no job registry. `/jobs` draws them as a tree, which a host rebuilds from the jobs and agent lineage.
 */
export function listRpcJobs(session: AgentSession): RpcAsyncJobsResult {
	const tree = session.getAsyncJobTree();
	if (!tree) return { jobs: [], agents: [] };
	const now = Date.now();
	return {
		jobs: [...tree.running, ...tree.recent].map(item => toRpcAsyncJob(item, now)),
		agents: tree.agents.map(({ id, parentId }) => ({ id, parentId })),
	};
}

/**
 * Pushes `async_jobs_update` when the job list or a job's widget changes: one leading frame, then at most one
 * trailing frame per 250 ms window with the latest list. Identical consecutive lists are not sent again.
 */
export class RpcAsyncJobsEmitter {
	readonly #session: AgentSession;
	readonly #output: (frame: RpcAsyncJobsUpdateFrame) => void;
	readonly #unsubscribe: Array<() => void> = [];
	#timer: NodeJS.Timeout | undefined;
	#lastEmitAt: number | undefined;
	#lastStateKey: string | undefined;
	#pendingWidget = false;
	#disposed = false;

	constructor(session: AgentSession, output: (frame: RpcAsyncJobsUpdateFrame) => void) {
		this.#session = session;
		this.#output = output;
		const manager = session.asyncJobManager;
		if (!manager) return;
		this.#unsubscribe.push(
			manager.onJobsChanged(() => this.#schedule()),
			manager.onJobSettled(() => this.#schedule()),
		);
		if (manager.widgets) this.#unsubscribe.push(manager.widgets.subscribe(() => this.#schedule(true)));
	}

	#emit(force: boolean): void {
		if (this.#disposed) return;
		if (this.#timer !== undefined) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
		const { jobs } = listRpcJobs(this.#session);
		// Every field but `elapsedMs`: it moves with the clock, not a change in the list.
		const stateKey = JSON.stringify(jobs, (key, value) => (key === "elapsedMs" ? undefined : value));
		if (!force && stateKey === this.#lastStateKey) return;
		this.#lastEmitAt = Date.now();
		this.#lastStateKey = stateKey;
		this.#output({ type: "async_jobs_update", jobs });
	}

	#schedule(widget = false): void {
		if (this.#disposed) return;
		if (widget) this.#pendingWidget = true;
		if (this.#timer !== undefined) return;
		const wait =
			this.#lastEmitAt === undefined
				? 0
				: Math.max(0, ASYNC_JOBS_UPDATE_INTERVAL_MS - (Date.now() - this.#lastEmitAt));
		if (wait === 0) {
			const force = this.#pendingWidget;
			this.#pendingWidget = false;
			this.#emit(force);
			return;
		}
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			const force = this.#pendingWidget;
			this.#pendingWidget = false;
			this.#emit(force);
		}, wait);
		this.#timer.unref?.();
	}

	/** Stop pushing updates, dropping a pending frame and every subscription. */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		if (this.#timer !== undefined) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
		for (const unsubscribe of this.#unsubscribe) unsubscribe();
		this.#unsubscribe.length = 0;
	}
}
