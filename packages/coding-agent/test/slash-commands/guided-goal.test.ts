import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { tuiSlash } from "../helpers/codingagen-29";

describe("/guided-goal slash command", () => {
	it("clears the slash draft before the interview turn resolves", async () => {
		// The handler blocks for the whole kickoff turn; an answer typed while the first question
		// streams must never be wiped, so the draft clears before it resolves.
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const h = tuiSlash({ handleGuidedGoalCommand: vi.fn(() => promise) });
		const images: ImageContent[] = [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }];
		const input = { images, imageLinks: ["file:///shot.png"] };

		const dispatched = h.run("/guided-goal ship the release", { input });
		expect(h.composer.clearDraft).toHaveBeenCalled();
		h.composer.clearDraft.mockClear();

		resolve(true);
		expect(await dispatched).toEqual({ pending: true });
		expect(h.composer.clearDraft).not.toHaveBeenCalled();
		expect(h.handleGuidedGoalCommand).toHaveBeenCalledWith("ship the release", input);
	});

	it("passes no objective for a bare invocation", async () => {
		const h = tuiSlash({ handleGuidedGoalCommand: vi.fn(async () => true) });
		expect(await h.run("/guided-goal   ")).toEqual({ pending: true });
		expect(h.handleGuidedGoalCommand).toHaveBeenCalledWith(undefined, undefined);
	});
});
