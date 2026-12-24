/**
 * Worker entry (`__omp_worker_judgment_cache`): runs {@link migrateJudgmentCache} for each
 * {@link JudgmentMaintenance} it receives and replies `null` on success or the error text.
 */
import { parentPort } from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { migrateJudgmentCache } from "./cache-migration";
import type { JudgmentMaintenance } from "./cache-worker-client";

if (!parentPort) throw new Error("judgment cache worker: missing parent port");
const port = parentPort;
async function migrate(message: unknown): Promise<void> {
	try {
		const { path, prune } = message as JudgmentMaintenance;
		await migrateJudgmentCache(path, prune);
		port.postMessage(null);
	} catch (error) {
		port.postMessage(String(error));
	}
}
const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(migrate);
else port.on("message", migrate);
