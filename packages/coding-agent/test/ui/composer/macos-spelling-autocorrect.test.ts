import { describe, expect, mock, test } from "bun:test";
import { MacOSSpellingProvider, type SpellingBackend } from "../../../src/modes/view-model/prompt/macos-spelling";

describe("macOS autocorrect", () => {
	test("judges a candidate on the whole logical line the typo pass checks", async () => {
		const autocorrectWord = mock(async () => "received");
		const backend: SpellingBackend = {
			isAvailable: () => true,
			checkSpelling: async () => [{ start: 0, length: 8 }],
			autocorrectWord,
			spellingGuesses: async () => [],
		};
		const provider = new MacOSSpellingProvider(backend);
		provider.setFeatures({ typoDetection: false, autocorrect: true });

		expect(await provider.tryAutocorrect(["alpha bravo", "recieved and more"], 1, 9)).toEqual({
			replaceLen: 9,
			insert: "received ",
		});
		expect(autocorrectWord).toHaveBeenCalledWith("recieved and more", 0, 8);
	});
});
