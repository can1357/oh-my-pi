import { afterAll, expect, it } from "bun:test";
import { logger } from "@oh-my-pi/pi-utils";
import { logTurnError } from "../../src/session/messages";
import { assistant } from "../helpers/session-dirs-3";

const events: logger.LogEvent[] = [];
afterAll(logger.registerLogSink(event => events.push(event)));

// Issue #6177: provider stream failures must be diagnosable from the main log alone.
it("logTurnError warns with the provider error fields only for provider error turns", () => {
	const fields = { errorMessage: "stream stall", errorStatus: 500, errorId: 42, requestId: "req_011Cabc" };
	logTurnError(assistant([], { stopReason: "stop" }));
	// The agent logged this throw with its stack; it is no provider error.
	logTurnError(assistant([], { stopReason: "error", errorMessage: "x is not a function", errorInternal: true }));
	expect(events.some(e => e.message === "agent turn ended with provider error")).toBe(false);
	logTurnError(assistant([], { stopReason: "error", provider: "cursor", model: "composer-2.5", ...fields }));
	expect(events.filter(e => e.message === "agent turn ended with provider error")).toMatchObject([
		{ level: "warn", context: { provider: "cursor", model: "composer-2.5", ...fields } },
	]);
});
