/**
 * Persisted-history worker thread: runs {@link readPersistedAgentHistoryInline}
 * off the UI event loop. Spawned by `persisted-history-client.ts` through the
 * CLI host's `__omp_worker_persisted_history` selector, or loaded directly
 * outside a CLI host.
 */
import { parentPort } from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import type { AgentHistorySummary } from "./agent-registry";
import { readPersistedAgentHistoryInline, type PersistedTranscript } from "./persisted-scan";

/** Request sent from the main thread to the persisted-history worker. */
export interface PersistedHistoryWorkerInbound {
	id: number;
	transcript: PersistedTranscript;
}

/** Reply sent from the persisted-history worker back to the main thread. */
export type PersistedHistoryWorkerOutbound =
	| { id: number; history: AgentHistorySummary }
	| { id: number; error: string };

if (!parentPort) throw new Error("History worker requires a parent port");

const port = parentPort;

function send(reply: PersistedHistoryWorkerOutbound): void {
	port.postMessage(reply);
}

function isInbound(data: unknown): data is PersistedHistoryWorkerInbound {
	if (typeof data !== "object" || data === null) return false;
	if (!("id" in data) || typeof data.id !== "number") return false;
	if (!("transcript" in data) || typeof data.transcript !== "object" || data.transcript === null) return false;
	const { transcript } = data;
	return (
		"id" in transcript &&
		typeof transcript.id === "string" &&
		"sessionFile" in transcript &&
		typeof transcript.sessionFile === "string" &&
		(!("createdAt" in transcript) ||
			transcript.createdAt === undefined ||
			typeof transcript.createdAt === "number") &&
		(!("lastActivity" in transcript) ||
			transcript.lastActivity === undefined ||
			typeof transcript.lastActivity === "number")
	);
}

async function load(request: PersistedHistoryWorkerInbound): Promise<void> {
	try {
		const history = await readPersistedAgentHistoryInline(request.transcript, () => true);
		send({ id: request.id, history });
	} catch (error) {
		send({ id: request.id, error: error instanceof Error ? error.message : String(error) });
	}
}

function handle(data: unknown): void {
	if (!isInbound(data)) {
		if (typeof data === "object" && data !== null && "id" in data && typeof data.id === "number") {
			send({ id: data.id, error: "Invalid persisted-history worker request" });
		}
		return;
	}
	void load(data);
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(handle);
else port.on("message", handle);
