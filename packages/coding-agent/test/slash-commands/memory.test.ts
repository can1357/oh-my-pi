import { describe, expect, it, vi } from "bun:test";
import { tuiSlash } from "../helpers/codingagen-29";

describe("/memory slash command", () => {
	it.each(["/memory view", "/memory    stats"])(
		"routes the raw command text %j through the memory handler",
		async input => {
			const h = tuiSlash({ handleMemoryCommand: vi.fn(async () => {}) });
			expect(await h.run(input)).toBe(true);
			expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
			expect(h.handleMemoryCommand).toHaveBeenCalledWith(input);
		},
	);
});
