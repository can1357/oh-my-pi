import { afterAll, expect, it } from "bun:test";
import { logger } from "@oh-my-pi/pi-utils";
import { logProviderTurnError } from "../../src/session/messages";
import { assistant } from "../helpers/session-dirs-3";

const events: logger.LogEvent[] = [];
afterAll(logger.registerLogSink(event => events.push(event)));

// Issue #6177: provider stream failures must be diagnosable from the main log alone.
it("logProviderTurnError warns with the provider error fields only for stopReason:error", () => {
	const fields = { errorMessage: "stream stall", errorStatus: 500, errorId: 42, requestId: "req_011Cabc" };
	logProviderTurnError(assistant([], { stopReason: "stop" }));
	expect(events.some(e => e.message === "agent turn ended with provider error")).toBe(false);
	logProviderTurnError(assistant([], { stopReason: "error", provider: "cursor", model: "composer-2.5", ...fields }));
	expect(events.filter(e => e.message === "agent turn ended with provider error")).toMatchObject([
		{ level: "warn", context: { provider: "cursor", model: "composer-2.5", ...fields } },
	]);
});
