/**
 * Worker entry (`__omp_worker_model_perf`): stores one process's model speed samples, so waiting for
 * the disk or a database lock never stops the host's event loop.
 */
import { parentPort } from "node:worker_threads";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { type ModelPerfBatch, ModelPerfStore } from "./model-perf-store";

export type ModelPerfRequest =
	| { type: "open"; dbPath: string; agentDbPath: string }
	| { type: "apply"; writer: string; batches: ModelPerfBatch[] }
	| { type: "backfill"; statsDbPath: string }
	| { type: "close" };

export type ModelPerfReply =
	| { type: "opened" }
	| { type: "applied"; seq: number }
	| { type: "failed"; error: string }
	| { type: "backfilled"; imported: number }
	| { type: "closed" };

if (!parentPort) throw new Error("model perf worker: missing parent port");
const port = parentPort;
let store: ModelPerfStore | undefined;

function reply(message: ModelPerfReply): void {
	port.postMessage(message);
}

async function handle(data: unknown): Promise<void> {
	const request = data as ModelPerfRequest;
	try {
		switch (request.type) {
			case "open":
				store = new ModelPerfStore(request.dbPath, request.agentDbPath);
				reply({ type: "opened" });
				return;
			case "apply":
				// The open failed and said so.
				if (!store) return;
				store.apply(request.writer, request.batches);
				reply({ type: "applied", seq: request.batches.at(-1)?.seq ?? 0 });
				return;
			case "backfill":
				reply({ type: "backfilled", imported: (await store?.backfill(request.statsDbPath)) ?? 0 });
				return;
			case "close":
				store?.close();
				store = undefined;
				reply({ type: "closed" });
				return;
		}
	} catch (error) {
		reply({ type: "failed", error: String(error) });
	}
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(handle);
else port.on("message", handle);
