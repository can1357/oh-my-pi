import * as os from "node:os";
import { parentPort } from "node:worker_threads";
import { ColdStore } from "../../src/session/cold-store";

/** `ping(SPILL)`: open a cold store and keep it. */
export const SPILL = -1;
/** `ping(DROP)`: let every store but the first go and collect garbage. */
export const DROP = -2;

const stores: (ColdStore | undefined)[] = [];

// Evaluated before the real entry, so this listener acts on a ping before the entry answers it.
parentPort?.on("message", (message: unknown) => {
	if (typeof message !== "object" || message === null || Reflect.get(message, "m") !== "ping") return;
	const nonce: unknown = Reflect.get(message, "a")?.[0];
	if (nonce === SPILL) stores.push(ColdStore.open(os.tmpdir()));
	if (nonce === DROP) {
		stores.length = 1;
		Bun.gc(true);
	}
});
