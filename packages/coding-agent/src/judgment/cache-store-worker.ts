/**
 * Worker entry (`__omp_worker_judgment_cache_store`): holds one process's {@link JudgmentCache}, so
 * waiting for the disk or a database lock never stops the host's event loop. Requests run in the order
 * they were sent: a lookup sees every write sent before it.
 */
import { parentPort } from "node:worker_threads";
import { type Answer, idMap, type Question } from "@oh-my-pi/pi-ai";
import { setInteractiveHost } from "@oh-my-pi/pi-utils/env";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { type BilledAnswers, JudgmentCache } from "./cache";

/** An id-keyed record as entries: a structured clone would give it `Object.prototype`, which has ids of its own. */
export type IdEntries<T> = [id: string, value: T][];

export type JudgmentCacheRequest =
	| { type: "open"; path: string; interactiveHost: boolean }
	| { type: "lookup"; id: number; stateId: string; model: string; questions: IdEntries<Question> }
	| {
			type: "record";
			model: string;
			stateId: string;
			state: string;
			questions: IdEntries<Question>;
			result: Omit<BilledAnswers, "answers"> & { answers: IdEntries<Answer> };
	  }
	| { type: "close" };

export type JudgmentCacheReply =
	| { type: "opened" }
	| { type: "failed"; error: string }
	| { type: "found"; id: number; answers: IdEntries<Answer> }
	| { type: "recorded" }
	| { type: "closed" };

if (!parentPort) throw new Error("judgment cache store worker: missing parent port");
const port = parentPort;
let cache: JudgmentCache | undefined;

function reply(message: JudgmentCacheReply): void {
	port.postMessage(message);
}

/** The id-keyed record `entries` came from. */
function fromEntries<T>(entries: IdEntries<T>): Record<string, T> {
	const record = idMap<T>();
	for (const [id, value] of entries) record[id] = value;
	return record;
}

function handle(data: unknown): void {
	const request = data as JudgmentCacheRequest;
	switch (request.type) {
		case "open":
			// The flag is per thread, and it decides how long the open and the writes wait for a lock.
			setInteractiveHost(request.interactiveHost);
			try {
				cache = JudgmentCache.open(request.path);
				reply({ type: "opened" });
			} catch (error) {
				reply({ type: "failed", error: String(error) });
			}
			return;
		case "lookup": {
			const answers = cache?.find(request.stateId, request.model, fromEntries(request.questions)) ?? {};
			reply({ type: "found", id: request.id, answers: Object.entries(answers) });
			return;
		}
		case "record":
			cache?.record(request.model, request, fromEntries(request.questions), {
				...request.result,
				answers: fromEntries(request.result.answers),
			});
			reply({ type: "recorded" });
			return;
		case "close":
			cache?.close();
			cache = undefined;
			reply({ type: "closed" });
			return;
	}
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(handle);
else port.on("message", handle);
