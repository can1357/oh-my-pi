import { describe, expect, it, vi } from "bun:test";
import { tuiSlash } from "../helpers/codingagen-29";

describe("/setup slash command", () => {
	it.each(["/setup", "/setup providers", "/providers"])("opens provider setup for %j", async input => {
		const h = tuiSlash({ showProviderSetup: vi.fn(async () => {}) });
		expect(await h.run(input)).toBe(true);
		expect(h.showProviderSetup).toHaveBeenCalledTimes(1);
		expect(h.showWarning).not.toHaveBeenCalled();
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it.each([
		["/setup theme", "Usage: /setup [providers]"],
		["/providers theme", "Usage: /providers [providers]"],
	])("shows usage for the unsupported scene in %j", async (input, usage) => {
		const h = tuiSlash({ showProviderSetup: vi.fn(async () => {}) });
		expect(await h.run(input)).toBe(true);
		expect(h.showProviderSetup).not.toHaveBeenCalled();
		expect(h.showWarning).toHaveBeenCalledWith(usage);
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});
});
