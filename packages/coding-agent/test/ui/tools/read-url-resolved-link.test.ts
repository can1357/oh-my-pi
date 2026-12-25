import { expect, test } from "bun:test";
import type { ToolView, ToolViewState } from "../../../src/ui/tools/contract";
import { readPresenter } from "../../../src/ui/tools/read";

const state: ToolViewState = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };

function expectLink(view: ToolView | undefined, suffix: string) {
	const url = `https://example.com${suffix}`;
	const label = `example.com ${suffix}`;
	expect(view?.head).toMatchObject({ href: url, target: label });
	expect(view?.term).toMatchObject({ look: "read-url", link: url, description: label });
}

function result(path: string, finalUrl = path, isError = false) {
	const details = {
		kind: "url" as const,
		url: path,
		finalUrl,
		contentType: "text/plain",
		method: "GET",
		truncated: false,
		notes: [],
	};
	return readPresenter.result?.(
		{ content: [{ type: "text", text: isError ? "Error: 404" : "body" }], details, isError },
		state,
		{ path },
	);
}

test("a redirect links to the complete item identifier", () => {
	expectLink(result("https://example.org/start", "https://example.com/item:42"), "/item:42");
});

test("a pending range is stripped but a literal fallback restores it on the result", () => {
	const path = "https://example.com/doc:40-50";
	expectLink(readPresenter.call?.({ path }, state), "/doc");
	expectLink(result(path), "/doc:40-50");
});

test("a resolved query keeps the minutes even without a path", () => {
	expectLink(result("https://example.com?at=08:30"), "?at=08:30");
});

test("a pending query shows without its terminal control sequences", () => {
	const path = "https://example.com?q=\x1b[31mred";
	expect(readPresenter.call?.({ path }, state)?.term).toMatchObject({ link: path, description: "example.com ?q=red" });
});

test("a failed redirect links to the literal URL that failed", () => {
	expectLink(result("https://example.org/start", "https://example.com/doc?at=08:30", true), "/doc?at=08:30");
});
