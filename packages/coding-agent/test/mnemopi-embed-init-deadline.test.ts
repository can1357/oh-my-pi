/**
 * A machine-shared embed unit whose worker never answers `init` (a hung native load, a stalled
 * install, or a daemon connection that never opens) must not hold the caller forever: the first
 * turn's memory recall and the shutdown consolidation both await this load. The caller gets a
 * failure text at the deadline and falls back to keyword-only memory.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import * as daemonClientModule from "../src/daemon/client";
import { MnemopiEmbedClient } from "../src/mnemopi/embed-client";

const stalls: Array<{ mockRestore(): void }> = [];

afterEach(() => {
	for (const stall of stalls.splice(0)) stall.mockRestore();
});

it("fails a model load whose worker never reports ready instead of waiting forever", async () => {
	// The daemon never completes the unit open, so the init request never gets a reply.
	stalls.push(spyOn(daemonClientModule, "daemonClient").mockReturnValue(new Promise(() => {})));

	const error = await new MnemopiEmbedClient().load("fast-bge-base-en-v1.5", undefined, 50);

	expect(error).toBe("mnemopi embed worker did not finish init within 50ms");
});

it("retries a timed-out model load on a fresh daemon connection instead of the wedged one", async () => {
	const daemonClient = spyOn(daemonClientModule, "daemonClient").mockReturnValue(new Promise(() => {}));
	stalls.push(daemonClient);
	const client = new MnemopiEmbedClient();
	try {
		expect(await client.load("fast-bge-base-en-v1.5", undefined, 50)).toBe(
			"mnemopi embed worker did not finish init within 50ms",
		);
		expect(daemonClient).toHaveBeenCalledTimes(1);

		// The retry must not queue behind the wedged init: it opens its own unit connection.
		expect(await client.load("fast-bge-base-en-v1.5", undefined, 50)).toBe(
			"mnemopi embed worker did not finish init within 50ms",
		);
		expect(daemonClient).toHaveBeenCalledTimes(2);
	} finally {
		await client.terminate();
	}
});
