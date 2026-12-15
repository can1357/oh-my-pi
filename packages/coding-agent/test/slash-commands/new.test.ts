import { describe, expect, it, vi } from "bun:test";
import { tuiSlash } from "../helpers/codingagen-29";

const harness = () =>
	tuiSlash({
		handleNewCommand: vi.fn(async () => undefined),
		handleNewTerminalCommand: vi.fn(async (_placement: "pane" | "window") => undefined),
	});

describe("/new slash command", () => {
	it.each([
		["", undefined],
		[" pane", "pane"],
		[" window", "window"],
		[" tab", "window"],
	] as const)("routes /new%s to placement %p", async (argument, placement) => {
		const h = harness();
		expect(await h.run(`/new${argument}`)).toBe(true);
		// Bare /new keeps starting a new session in this process; placements open another pane or tab.
		if (placement === undefined) {
			expect(h.handleNewCommand).toHaveBeenCalledTimes(1);
			expect(h.handleNewTerminalCommand).not.toHaveBeenCalled();
		} else {
			expect(h.handleNewTerminalCommand.mock.calls).toEqual([[placement]]);
			expect(h.handleNewCommand).not.toHaveBeenCalled();
		}
	});

	it("consumes an invalid placement without starting or launching anything", async () => {
		const h = harness();
		expect(await h.run("/new pane extra")).toBe(true);
		expect(h.handleNewCommand).not.toHaveBeenCalled();
		expect(h.handleNewTerminalCommand).not.toHaveBeenCalled();
		expect(h.showWarning).toHaveBeenCalledTimes(1);
		expect(h.showError).not.toHaveBeenCalled();
	});
});
