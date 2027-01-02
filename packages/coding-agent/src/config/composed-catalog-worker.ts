/** Worker entry (`__omp_worker_composed_catalog`): stores the catalogs of `./composed-catalog`, one per request. */
import { parentPort } from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import {
	type ComposedCatalogReply,
	type ComposedCatalogRequest,
	composedCatalogDbPath,
	dropFormerCatalog,
	storeComposedCatalog,
} from "./composed-catalog";

if (!parentPort) throw new Error("composed catalog worker: missing parent port");
const port = parentPort;

async function handle(data: unknown): Promise<void> {
	const { cacheDbPath, catalog } = data as ComposedCatalogRequest;
	let reply: ComposedCatalogReply = {};
	try {
		await storeComposedCatalog(composedCatalogDbPath(cacheDbPath), catalog);
		dropFormerCatalog(cacheDbPath);
	} catch (error) {
		reply = { error: String(error) };
	}
	port.postMessage(reply);
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(handle);
else port.on("message", handle);
