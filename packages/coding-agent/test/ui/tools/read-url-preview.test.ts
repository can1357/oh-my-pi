import { describe, expect, it } from "bun:test";
import type { ReadUrlToolDetails } from "../../../src/tools/details/fetch";
import { readPresenter } from "../../../src/ui/tools/read";

const state = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };
const url = "https://example.com/page:42";
const header = `URL: ${url}\nContent-Type: text/plain\nMethod: GET\n\n---\n\n`;

function preview(text: string, overrides: Partial<ReadUrlToolDetails> = {}) {
	const details: ReadUrlToolDetails = {
		kind: "url",
		url,
		finalUrl: url,
		contentType: "text/plain",
		method: "GET",
		truncated: false,
		notes: [],
		...overrides,
	};
	const result = { content: [{ type: "text" as const, text }], details, isError: false };
	return readPresenter.result?.(result, state, { path: url })?.term;
}

describe("URL read previews", () => {
	it("keeps both sides of a raw separator and counts only nonblank lines", () => {
		const body = "first line\n---\n\nlast line";
		expect(preview(body, { raw: true })).toMatchObject({
			lines: ["first line", "---", "last line"],
			lineCount: 3,
			charCount: body.length,
		});
	});

	it("keeps a header-like document verbatim on a successful raw read", () => {
		const body = `${header}last line`;
		expect(preview(body, { raw: true })).toMatchObject({ lineCount: 5, charCount: body.length });
	});

	it("keeps URL text and separators in a headerless selection", () => {
		const body = `URL: ${url}\n---\n\nfirst\n---\n\nlast`;
		expect(preview(body)).toMatchObject({
			lines: [`URL: ${url}`, "---", "first", "---", "last"],
			charCount: body.length,
		});
	});

	it("removes only the generated header from a wrapped page", () => {
		const body = "---\n\ntitle\n---\n\nend";
		expect(preview(header + body)).toMatchObject({ lines: ["---", "title", "---", "end"], charCount: body.length });
	});

	it("excludes the literal URL fallback note and page notes from the body", () => {
		const note = `Read the literal URL ${url} (selector included) because https://example.com/page has only 2 lines`;
		const text = `[${note}]\nURL: ${url}\nContent-Type: text/plain\nMethod: GET\nNotes: redirected\n\n---\n\nbody`;
		expect(preview(text, { notes: [note, "redirected"] })).toMatchObject({ lines: ["body"], charCount: 4 });
	});

	it("shows zero content for an empty raw response", () => {
		expect(preview(header, { raw: true })).toMatchObject({ lines: [], lineCount: 0, charCount: 0 });
	});

	it.each(["failed", "blocked"])("excludes the raw %s status header but keeps the response", method => {
		const text = `URL: ${url}\nContent-Type: text/plain\nMethod: ${method}\nNotes: HTTP 403\n\n---\n\ndenied`;
		expect(preview(text, { raw: true, method, notes: ["HTTP 403"] })).toMatchObject({
			lines: ["denied"],
			charCount: 6,
		});
	});
});
