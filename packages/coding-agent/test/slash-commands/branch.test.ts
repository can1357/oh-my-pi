import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { tuiSlash } from "../helpers/codingagen-29";

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, overrides: { doubleEscapeAction: "none" } });
});

afterEach(() => {
	resetSettingsForTest();
});

describe("/branch slash command", () => {
	it("opens the branch selector even when double-Escape is disabled", async () => {
		const h = tuiSlash({ collabGuest: false, showTreeSelector: vi.fn(), showUserMessageSelector: vi.fn() });
		expect(await h.run("/branch")).toBe(true);
		expect(h.showUserMessageSelector).toHaveBeenCalledTimes(1);
		expect(h.showTreeSelector).not.toHaveBeenCalled();
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});
});
