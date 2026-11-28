import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import { postmortem } from "@oh-my-pi/pi-utils";
import Completions from "../src/commands/completions";

describe("Completions command exit contract", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("calls postmortem.quit(0) after writing completion script", async () => {
		const quitSpy = spyOn(postmortem, "quit").mockResolvedValue(undefined);
		// Report every write as complete so the script goes out in one call to fd 1.
		const writeSpy = spyOn(fs, "writeSync").mockReturnValue(Number.MAX_SAFE_INTEGER);
		const config = { bin: "omp", version: "0.0.0", commands: new Map() };
		const cmd = new Completions(["zsh"], config);
		await cmd.run();

		expect(writeSpy.mock.calls[0]?.[0]).toBe(1);
		expect(quitSpy).toHaveBeenCalledWith(0);
	});
});
