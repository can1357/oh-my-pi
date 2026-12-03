import { describe, expect, it, vi } from "bun:test";
import { tuiSlash } from "../helpers/codingagen-29";

describe("/debug slash command", () => {
	it("opens the debug selector", async () => {
		const h = tuiSlash({ showDebugSelector: vi.fn() });
		expect(await h.run("/debug")).toBe(true);
		expect(h.showDebugSelector).toHaveBeenCalledTimes(1);
		expect(h.showStatus).not.toHaveBeenCalled();
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});
});
