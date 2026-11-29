import { afterEach, describe, expect, it, vi } from "bun:test";
import { PowerAssertion } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { powerAssertionOptions } from "../src/session/agent-session";
import { resetPowerBackendUnavailableForTests, startPowerAssertion } from "../src/session/power-assertion-backend";

describe("powerAssertionOptions", () => {
	it("asks for no assertion when sleep prevention is off", () => {
		expect(powerAssertionOptions("off")).toBeUndefined();
	});

	it("selects cumulative flags per mode", () => {
		expect(powerAssertionOptions("idle")).toMatchObject({ idle: true, display: false, system: false, user: false });
		expect(powerAssertionOptions("display")).toMatchObject({ idle: true, display: true, system: false, user: false });
		expect(powerAssertionOptions("system")).toMatchObject({ idle: true, display: true, system: true, user: true });
	});
});

describe("startPowerAssertion", () => {
	const options = powerAssertionOptions("idle")!;
	afterEach(() => {
		vi.restoreAllMocks();
		resetPowerBackendUnavailableForTests();
	});

	it.each([
		[
			"PowerBackendUnavailable: Unable to connect to the system bus: I/O error: No such file or directory (os error 2)",
			false,
		],
		["Unable to connect to the system bus: I/O error: Connection refused (os error 111)", true],
		["login1 Inhibit failed: access denied", true],
	] as const)("handles power backend error %s", (message, canRetry) => {
		resetPowerBackendUnavailableForTests();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const start = vi.fn(() => {
			throw new Error(message);
		});
		expect(startPowerAssertion(options, start)).toBeUndefined();
		expect(startPowerAssertion(options, start)).toBeUndefined();
		expect(start).toHaveBeenCalledTimes(canRetry ? 2 : 1);
		expect(warn).toHaveBeenCalledTimes(canRetry ? 2 : 0);
		expect(debug).toHaveBeenCalledTimes(canRetry ? 0 : 1);
	});

	it("calls the native PowerAssertion.start with its class as the receiver by default", () => {
		// napi class statics read their class from `this`; an unbound call throws
		// "Failed to create instance of class `start`" and no assertion is held.
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		let receiver: unknown;
		vi.spyOn(PowerAssertion, "start").mockImplementation(function (this: unknown) {
			receiver = this;
			throw new Error("stub");
		});
		startPowerAssertion(options);
		expect(receiver).toBe(PowerAssertion);
	});
});
