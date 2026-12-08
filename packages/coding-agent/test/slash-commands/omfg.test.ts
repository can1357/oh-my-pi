import { describe, expect, it, vi } from "bun:test";
import { tuiSlash } from "../helpers/codingagen-29";

describe("/omfg slash command", () => {
	it.each([
		[
			"/omfg    stop making unchecked casts in generated TypeScript",
			"stop making unchecked casts in generated TypeScript",
		],
		["/omfg   ", ""],
	])("routes the raw suffix of %j to the omfg handler", async (input, complaint) => {
		const h = tuiSlash({ handleOmfgCommand: vi.fn(async () => {}) });
		expect(await h.run(input)).toBe(true);
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
		expect(h.handleOmfgCommand).toHaveBeenCalledWith(complaint);
	});
});
