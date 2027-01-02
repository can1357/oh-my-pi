/** OSC 7501 run status and prompt marks in the interactive terminal. */
import { describe, expect, it, vi } from "bun:test";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { setRunStatus } from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { findNode } from "../../src/ui/node-tree";
import { createModeHarness, useModeHarness } from "../helpers/tcodingagen19";
import { captureTerminalWrites, disableStartupChrome } from "../helpers/Ucodingagen27";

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

describe("OSC 7501 negotiation under Zellij", () => {
	it.each([
		{ host: "Zellij", env: { ZELLIJ: "0" }, keepMarks: false },
		{ host: "tmux inside Zellij", env: { ZELLIJ: "0", TMUX: "/tmp/tmux.sock,42,0" }, keepMarks: true },
		{
			host: "cmux (answers OSC 7501, drops transient on prompt mark)",
			env: { CMUX_WORKSPACE_ID: "w1", CMUX_SURFACE_ID: "s1" },
			keepMarks: false,
		},
	])("keeps prompt navigation during a run in $host only without OSC 7501 support", async ({ env, keepMarks }) => {
		const harness = await createModeHarness({ terminal: { env } });
		const { mode, term } = harness;
		const capture = captureTerminalWrites();
		try {
			disableStartupChrome(mode.settings);
			await mode.init({ suppressWelcomeIntro: true });
			const queried = term.memory.output.join("").includes("\x1b]7501;?\x1b\\");
			expect(queried).toBe(!keepMarks); // tmux must not forward a probe to the outer Zellij.
			if (!keepMarks)
				term.feed("\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\");

			setRunStatus({ state: "working" });
			expect(term.memory.output.join("")).toContain("\x1b]7501;state=working:app=omp\x1b\\");
			const prompt = mode.presentMessage({ role: "user", content: "Keep working", timestamp: 1 });
			const card = prompt && findNode(prompt.node, node => node.props().role === "omp.user");
			if (!card) throw new Error("User prompt was not rendered");
			const { historyMark } = renderBlock(card, 80, { theme: PLAIN_THEME });
			if (keepMarks) expect(historyMark?.before).toContain("\x1b]133;A\x07");
			else expect(historyMark).toBeUndefined();
		} finally {
			setRunStatus({ state: "idle" });
			try {
				await harness.dispose();
			} finally {
				capture.restore();
			}
		}
	});
});
