/** `omp --smoke-test`'s JS evaluator probe, including its contained handshake. */
import { describe, expect, it } from "bun:test";
import { smokeTestJsEvalWorker } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { CONTAINED_SOURCE_RUNS, SANDBOX_BACKEND_PRESENT } from "../helpers/sandbox-test-state";

describe.skipIf(!SANDBOX_BACKEND_PRESENT || !CONTAINED_SOURCE_RUNS)("JS eval worker smoke test", () => {
	it("passes for the isolated and the contained evaluator", async () => {
		await expect(smokeTestJsEvalWorker()).resolves.toBeUndefined();
	}, 120_000);
});
