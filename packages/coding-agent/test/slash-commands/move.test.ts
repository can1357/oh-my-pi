import { describe, expect, it, vi } from "bun:test";
import { tuiSlash } from "../helpers/codingagen-29";

describe("/move slash command", () => {
	it.each([
		["/move /tmp/project", "/tmp/project"],
		["/move   ", undefined],
	])("routes %j to the move handler with path %p", async (input, target) => {
		const h = tuiSlash({ handleMoveCommand: vi.fn(async () => {}) });
		expect(await h.run(input)).toBe(true);
		expect(h.showError).not.toHaveBeenCalled();
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
		expect(h.handleMoveCommand).toHaveBeenCalledWith(target);
	});
});
