/**
 * RPC projection of the background jobs `/jobs` reads: the session's own and its subagents', running first,
 * then the newest settled ones, as one flat list, plus the agent lineage that nests them.
 */
import type { AgentSession } from "../../session/agent-session";
import type { AsyncJobSnapshotItem } from "../../session/agent-session-types";
import type { RpcAsyncJob, RpcAsyncJobsResult } from "./rpc-types";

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
