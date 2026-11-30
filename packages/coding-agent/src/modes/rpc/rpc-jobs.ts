/**
 * RPC projection of the background-job tree: the `/jobs` panel's data served
 * read-only to GUI hosts. Running jobs first, then recent, with the nested
 * subagent tree so a client can indent rows exactly as the TUI does.
 */
import type { AgentSession } from "../../session/agent-session";
import type { AsyncJobSnapshotItem } from "../../session/agent-session-types";
import { buildJobTree } from "../view-model/overlays/job-tree";
import type { RpcAsyncJobItem, RpcJobTreeRow, RpcJobsResult } from "./rpc-types";

/** Map an upstream job snapshot row to the wire item the GUI contract consumes. */
function toRpcJobItem(item: AsyncJobSnapshotItem): RpcAsyncJobItem {
	return {
		id: item.id,
		type: item.type,
		status: item.status,
		label: item.label,
		...(item.intent !== undefined ? { intent: item.intent } : {}),
		...(item.caption !== undefined ? { caption: item.caption } : {}),
		...(item.command !== undefined ? { command: item.command } : {}),
		startTime: item.startTime,
		// Upstream names the settle time `endTime`; the GUI contract reads `endedAt`.
		...(item.endTime !== undefined ? { endedAt: item.endTime } : {}),
		...(item.agentId !== undefined ? { agentId: item.agentId } : {}),
		...(item.ownerId !== undefined ? { ownerId: item.ownerId } : {}),
	};
}

/**
 * `/jobs` parity: running jobs first, then recent (the same snapshot the slash
 * command reads), with the nested subagent tree. A session without an async-job
 * registry lists no jobs.
 */
export function buildRpcJobs(session: AgentSession): RpcJobsResult {
	const snapshot = session.getAsyncJobSnapshot({ recentLimit: 5 });
	if (!snapshot) return { jobs: [] };
	const jobs = [...snapshot.running, ...snapshot.recent].map(toRpcJobItem);
	const tree = session.getAsyncJobTree();
	if (!tree) return { jobs };
	const rows = buildJobTree([...tree.running, ...tree.recent], tree.agents, tree.rootId).map((row): RpcJobTreeRow =>
		row.kind === "agent"
			? { depth: row.depth, agentId: row.agent.id }
			: { depth: row.depth, job: toRpcJobItem(row.job), ...(row.agent ? { agentId: row.agent.id } : {}) },
	);
	return { jobs, tree: rows };
}
