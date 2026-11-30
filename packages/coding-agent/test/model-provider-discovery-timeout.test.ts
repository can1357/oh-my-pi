import { describe, expect, it } from "bun:test";
import { withModelDiscoveryTimeout } from "@oh-my-pi/pi-coding-agent/config/model-provider-discovery";

describe("withModelDiscoveryTimeout", () => {
	it("aborts the signal passed to run when the timeout expires", async () => {
		let settledByAbort = false;
		const run = (signal: AbortSignal) => {
			const { promise, reject } = Promise.withResolvers<string>();
			signal.addEventListener("abort", () => {
				settledByAbort = true;
				reject(signal.reason);
			});
			return promise;
		};

		await expect(withModelDiscoveryTimeout(15, run)).rejects.toThrow("model discovery timed out after 15ms");
		expect(settledByAbort).toBe(true);
	});

	it("clears the timeout without aborting on fast completion", async () => {
		let captured: AbortSignal | undefined;
		const value = await withModelDiscoveryTimeout(50, async signal => {
			captured = signal;
			return "ok";
		});
		expect(value).toBe("ok");
		// Real time: the timer under test lives inside the helper and must never fire.
		await Bun.sleep(70);
		expect(captured?.aborted).toBe(false);
	});
});
