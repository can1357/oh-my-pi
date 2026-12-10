import { describe, expect, it } from "bun:test";
import type { ToolResult, ToolViewState } from "../../../src/ui/tools/contract";
import { readPresenter } from "../../../src/ui/tools/read";

const state: ToolViewState = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };

/** The terminal look of the card `read` draws for `result` of `path`. */
function lookOf(path: string, result: ToolResult): unknown {
	return readPresenter.result?.(result as never, state, { path })?.term?.look;
}

describe("read result routing for URL-shaped paths", () => {
	it("draws a `;` list led by a URL as a plain read instead of throwing in the URL card", () => {
		const path = "https://example.com/x;a.txt";
		const result: ToolResult = {
			content: [{ type: "text", text: "line1\n\nhello" }],
			details: {
				notes: ["Note: interpreted as 2 paths: https://example.com/x, a.txt"],
				displayReadTargets: ["https://example.com/x", "a.txt"],
				displayReadTargetLinks: [null, "/tmp/a.txt"],
			},
			isError: false,
		};
		expect(lookOf(path, result)).toBe("read");
	});

	it("draws a URL read without URL details as a plain read", () => {
		expect(
			lookOf("https://example.com/x", { content: [{ type: "text", text: "body" }], details: {}, isError: false }),
		).toBe("read");
	});

	it("keeps URL details and failed URL reads on the URL card", () => {
		const details = {
			kind: "url",
			url: "https://example.com/x",
			finalUrl: "https://example.com/x",
			contentType: "text/plain",
			method: "GET",
			truncated: false,
			notes: [],
		};
		expect(
			lookOf("https://example.com/x", { content: [{ type: "text", text: "body" }], details, isError: false }),
		).toBe("read-url");
		expect(lookOf("https://example.com/x", { content: [{ type: "text", text: "Error: 404" }], isError: true })).toBe(
			"read-url",
		);
	});
});
