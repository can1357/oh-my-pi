import { afterAll, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";

// Regression: `setTransports({ file: false, console: false })` left the shared singleton with zero transports but not
// silent, so every later emit — in any later test file of the process — `console.error`'d "[winston] Attempt to write
// logs with no transports…". Disabling all transports must be a clean no-op.

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-logger-no-transports-"));

afterAll(() => {
	logger.setTransports({ file: false, console: false });
	fs.rmSync(tempDir, { force: true, recursive: true });
});

it("logger does not warn on emit when every transport is disabled", () => {
	// Ensure the singleton exists, then drop all transports at runtime.
	logger.setTransports({ file: tempDir, console: false });
	logger.info("no-transports-warmup");
	logger.setTransports({ file: false, console: false });
	const errorSpy = spyOn(console, "error");
	try {
		logger.warn("OAuth token refresh failed", { provider: "unit-oauth-select", error: "Error: invalid_grant" });
	} finally {
		errorSpy.mockRestore();
	}
	const warnings = errorSpy.mock.calls
		.flat()
		.filter(arg => String(arg).includes("Attempt to write logs with no transports"));
	expect(warnings).toEqual([]);
});
