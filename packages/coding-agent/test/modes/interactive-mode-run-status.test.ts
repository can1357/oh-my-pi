/** The run status (title separator + OSC 7501) between Enter and the run's `agent_start`. */
import { describe, expect, it, vi } from "bun:test";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { setRunStatus } from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { useModeHarness } from "../helpers/tcodingagen19";

describe("run status of an accepted prompt", () => {
	const harness = useModeHarness({ terminal: { columns: 120, rows: 32 } });

	const titleStates = () => {
		setRunStatus({ state: "done" });
		return vi.spyOn(titleGenerator, "setTerminalTitleState").mockImplementation(() => {});
	};

	it("reports working on accept, before the session prepares the turn", () => {
		const title = titleStates();
		harness.mode.startPendingSubmission({ text: "fix the build" });
		expect(title).toHaveBeenLastCalledWith("working");
	});

	it("goes back to idle when the submission is cancelled before it starts", () => {
		const title = titleStates();
		harness.mode.startPendingSubmission({ text: "fix the build" });
		expect(harness.mode.cancelPendingSubmission()).toBe(true);
		expect(title).toHaveBeenLastCalledWith("idle");
	});

	it.each([
		["the prompt runs no turn", () => Promise.resolve(false)],
		["preparation fails", () => Promise.reject(new Error("before_agent_start failed"))],
	])("goes back to idle when %s", async (_name, prompt) => {
		const { mode, session } = harness;
		vi.spyOn(session, "prompt").mockImplementation(prompt);
		const title = titleStates();
		await submitInteractiveInput(mode, session, mode.startPendingSubmission({ text: "fix the build" }));
		expect(title).toHaveBeenLastCalledWith("idle");
	});

	it("keeps the status a started run reported", async () => {
		const { mode, session } = harness;
		vi.spyOn(session, "prompt").mockImplementation(async () => {
			// The run's own transitions, as `EventController` publishes them.
			setRunStatus({ state: "working" });
			setRunStatus({ state: "done" });
			return true;
		});
		const title = titleStates();
		await submitInteractiveInput(mode, session, mode.startPendingSubmission({ text: "fix the build" }));
		expect(title.mock.calls.map(([state]) => state)).toEqual(["working", "working", "idle"]);
	});
});
