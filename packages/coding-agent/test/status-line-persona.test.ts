import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeStatusLines, segmentText, statusFacts, statusLine, statusSession } from "./helpers/session-status-line";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(resetSettingsForTest);

afterEach(disposeStatusLines);

describe("agent_persona status-line segment", () => {
	it("shows the active persona's name", () => {
		expect(segmentText("agent_persona", statusFacts({ persona: "build" }))).toBe("(build)");
	});

	it("strips control characters from the name", () => {
		expect(segmentText("agent_persona", statusFacts({ persona: "bu\u001b[31mild\n" }))).not.toMatch(/[\u001b\n]/);
	});

	it("is hidden without a persona", () => {
		expect(segmentText("agent_persona", statusFacts())).toBeNull();
	});

	it("takes the persona from the viewed session's facts", () => {
		const line = statusLine(statusSession({ activePersonaName: "plan" }));
		expect(line.facts().persona).toBe("plan");
		expect(statusLine(statusSession({ activePersonaName: null })).facts().persona).toBeUndefined();
	});
});
