import { afterEach, expect, it, vi } from "bun:test";
import CommitCommand from "@oh-my-pi/pi-coding-agent/commands/commit";
import * as pipeline from "@oh-my-pi/pi-coding-agent/commit";
import { postmortem } from "@oh-my-pi/pi-utils";
import * as theme from "../src/ui/theme/service";

function start() {
	vi.spyOn(theme, "initTheme").mockImplementation(() => {});
	return {
		run: vi.spyOn(pipeline, "runCommitCommand"),
		quit: vi.spyOn(postmortem, "quit").mockResolvedValue(undefined),
		command: new CommitCommand([], { bin: "omp", version: "test", commands: new Map() }),
	};
}

afterEach(() => vi.restoreAllMocks());

it.each([
	[false, 0],
	[true, 1],
])("exits after the pipeline (fallback %s, status %s; #1041)", async (usedFallback, code) => {
	const { run, quit, command } = start();
	const complete = Promise.withResolvers<{ usedFallback: boolean }>();
	run.mockReturnValue(complete.promise);
	const running = command.run();
	expect(quit).not.toHaveBeenCalled();
	complete.resolve({ usedFallback });
	await running;
	expect(quit).toHaveBeenCalledTimes(1);
	expect(quit).toHaveBeenCalledWith(code);
});

it("propagates unexpected pipeline failures without issuing a successful exit", async () => {
	const { run, quit, command } = start();
	run.mockRejectedValue(new Error("commit was not created"));
	await expect(command.run()).rejects.toThrow("commit was not created");
	expect(quit).not.toHaveBeenCalled();
});

it("maps a hook refusal to exit code 1 rather than rethrowing (#7834)", async () => {
	const { run, quit, command } = start();
	run.mockRejectedValue(new pipeline.CommitAbortedError());
	await command.run();
	expect(quit).toHaveBeenCalledWith(1);
});
