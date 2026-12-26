import { afterEach, describe, expect, it } from "bun:test";
import { closeTextPrediction, textPredictionBackend } from "../src/predict/client";
import { daemonLockHeld, IsolatedDaemon } from "./fixtures/daemon-harness";
import { withEnv } from "./helpers/Ucodingagen4";

describe("text prediction client", () => {
	afterEach(() => {
		closeTextPrediction();
	});

	// A daemon the test runner reached would be the user's, and the predict unit's lease
	// window keeps it running long after the test process exits.
	it("shows no ghost text and never starts a daemon under the test runner", async () => {
		const daemon = await IsolatedDaemon.create();
		try {
			// Bun keeps a caller's NODE_ENV, so the file name alone does not mark this process a test runner.
			await withEnv({ PI_TEST_RUNTIME: "1" }, async () => {
				expect(await textPredictionBackend("auto").complete("", "hel")).toBeNull();
				expect(daemonLockHeld()).toBe(false);
			});
		} finally {
			await daemon.dispose();
		}
	}, 30_000);
});
