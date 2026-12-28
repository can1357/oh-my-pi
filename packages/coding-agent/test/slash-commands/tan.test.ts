import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { tuiSlash } from "../helpers/codingagen-29";

describe("/tan slash command", () => {
	it.each([
		["/tan    investigate why prompt cache reuse matters here", "investigate why prompt cache reuse matters here"],
		["/tan   ", ""],
	])("routes the raw suffix of %j to the tan handler", async (input, work) => {
		const h = tuiSlash({ handleTanCommand: vi.fn(async (_work: string, _images?: ImageContent[]) => true) });
		expect(await h.run(input)).toBe(true);
		expect(h.composer.clearDraft).toHaveBeenCalled();
		expect(h.handleTanCommand).toHaveBeenCalledWith(work, undefined, undefined);
	});
});
