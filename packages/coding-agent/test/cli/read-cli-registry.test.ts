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
		["a scheme-less www. YouTube question", "www.youtube.com/watch?v=jNQXAC9IVRw&q=What does he say?"],
		[
			"a scheme-less www. X post question after an ordinary URL",
			"https://example.com;www.x.com/NASA/status/123?q=what",
		],
		["a YouTube question naming an h:mm:ss timestamp", "https://youtu.be/jNQXAC9IVRw?q=What happens at 1:23:45"],
		[
			"a social video question naming an h:mm:ss timestamp",
			"https://x.com/NASA/status/123?q=What happens at 1:23:45",
		],
		[
			"a YouTube question naming an h:mm:ss timestamp after an ordinary URL",
			"https://example.com;https://youtu.be/jNQXAC9IVRw?q=What at 1:23:45",
		],
		[
			"YouTube questions whose clip windows only clash when the list is parsed as one URL",
			"https://youtu.be/jNQXAC9IVRw?t=90&q=A;https://youtu.be/dQw4w9WgXcQ?start=0&end=30&q=B",
		],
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
