/**
 * Worker entry (`__omp_worker_judgment_cache`): runs {@link migrateJudgmentCache} for each
 * `JudgmentMaintenance` (`./cache-worker-client`) it receives and replies `null` on success or the error text.
 */
import { parentPort } from "node:worker_threads";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { migrateJudgmentCache } from "./cache-migration";

if (!parentPort) throw new Error("judgment cache worker: missing parent port");
const port = parentPort;
async function migrate(message: unknown): Promise<void> {
	try {
		if (!isRecord(message) || typeof message.path !== "string" || typeof message.prune !== "boolean")
			throw new Error("judgment cache worker: expected a string `path` and a boolean `prune`");
		await migrateJudgmentCache(message.path, message.prune);
		port.postMessage(null);
	} catch (error) {
		port.postMessage(String(error));
	}
}
const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(migrate);
else port.on("message", migrate);
