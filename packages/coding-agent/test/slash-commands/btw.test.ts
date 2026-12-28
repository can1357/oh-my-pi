import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { tuiSlash } from "../helpers/codingagen-29";

describe("/btw slash command", () => {
	it.each([
		["/btw    explain why the cache reuse matters here", "explain why the cache reuse matters here"],
		["/btw   ", ""],
	])("routes the raw suffix of %j to the btw handler", async (input, question) => {
		const h = tuiSlash({ handleBtwCommand: vi.fn(async (_question: string, _images?: ImageContent[]) => true) });
		expect(await h.run(input)).toBe(true);
		expect(h.composer.clearDraft).toHaveBeenCalled();
		expect(h.handleBtwCommand).toHaveBeenCalledWith(question, undefined, undefined, undefined);
	});
});
