import { describe, expect, it } from "bun:test";
import { readNeedsModelRegistry } from "../../src/cli/read-cli";

describe("readNeedsModelRegistry", () => {
	it.each([
		[
			"a YouTube question after an ordinary URL",
			"https://example.com;https://youtu.be/jNQXAC9IVRw?q=What does he say?",
		],
		["a social video question after an ordinary URL", "https://example.com;https://x.com/NASA/status/123?q=what"],
		["a YouTube question on its own", "https://youtu.be/jNQXAC9IVRw?q=What does he say?"],
	])("loads the registry for %s", (_name, readPath) => {
		expect(readNeedsModelRegistry(readPath, true)).toBe(true);
	});

	it("leaves plain URL lists and URL questions with URL reads off without a registry", () => {
		expect(readNeedsModelRegistry("https://example.com;https://example.org", true)).toBe(false);
		expect(
			readNeedsModelRegistry("https://example.com;https://youtu.be/jNQXAC9IVRw?q=What does he say?", false),
		).toBe(false);
	});
});
