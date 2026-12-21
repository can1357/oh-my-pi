import { expect, it } from "bun:test";
import { deviceCheckGenerateToken } from "../native/index.js";

// A locally built addon can predate the DeviceCheck binding; skip instead of failing on stale artifacts.
it.skipIf(typeof deviceCheckGenerateToken !== "function")("resolves the DCDevice.generateToken contract", async () => {
	const result = await deviceCheckGenerateToken();
	expect(typeof result.supported).toBe("boolean");
	expect(result.latencyMs).toBeGreaterThanOrEqual(0);
	if (process.platform !== "darwin") {
		expect(result.supported).toBe(false);
		return;
	}
	if (!result.supported) {
		expect(result.tokenBase64 ?? null).toBeNull();
		return;
	}
	// A supported device yields exactly one of token or error; network/Apple-service failures never throw.
	if (result.tokenBase64 === undefined) {
		expect(typeof result.error).toBe("string");
	} else {
		expect(result.tokenBase64).not.toBe("");
		expect(result.error ?? null).toBeNull();
	}
});
