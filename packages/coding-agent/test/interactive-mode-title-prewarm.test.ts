import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { tinyTitleClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { useModeHarness } from "./helpers/tcodingagen19";

// Issue #6462: the first submit used to spawn the local tiny-title worker synchronously ahead of
// the first frame. Startup now prewarms an idle worker for a local tiny role.
describe("InteractiveMode tiny-title prewarm", () => {
	const h = useModeHarness({ setToolUIContext: () => {} });
	// The test env exports PI_NO_TITLE, which disables titling and thus the prewarm gate.
	let previousNoTitle: string | undefined;
	beforeEach(() => {
		previousNoTitle = Bun.env.PI_NO_TITLE;
		delete Bun.env.PI_NO_TITLE;
	});
	afterEach(() => {
		if (previousNoTitle === undefined) delete Bun.env.PI_NO_TITLE;
		else Bun.env.PI_NO_TITLE = previousNoTitle;
	});

	it.each([
		["prewarms the configured local tiny role for an unnamed session", "local/lfm2.5-230m", false, true],
		["does not prewarm when the session is already named", "local/lfm2.5-230m", true, false],
		["does not prewarm an unconfigured default row", undefined, false, false],
		["does not prewarm a paid tiny role", "anthropic/claude-haiku-4-5", false, false],
	] as const)("%s", async (_label, role, named, prewarms) => {
		if (role) h.session.settings.setModelRole("tiny", role);
		if (named) vi.spyOn(h.mode.sessionManager, "getSessionName").mockReturnValue("resumed-session");
		const prewarm = vi.spyOn(tinyTitleClient, "prewarm").mockImplementation(() => {});
		// The tiny-title prewarm runs in init()'s deferred startup pass, right after the model-connection prewarm.
		const ran = Promise.withResolvers<void>();
		vi.spyOn(h.session, "prewarmModelConnection").mockImplementation(() => ran.resolve());

		await h.mode.init();
		await ran.promise;

		if (prewarms) expect(prewarm).toHaveBeenCalledWith("lfm2.5-230m");
		else expect(prewarm).not.toHaveBeenCalled();
	});
});
