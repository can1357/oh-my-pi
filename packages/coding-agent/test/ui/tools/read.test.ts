import { expect, test } from "bun:test";
import * as path from "node:path";
import * as url from "node:url";
import { readPresenter, type ReadTerm } from "../../../src/ui/tools/read";

const STATE = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };

test("a `;` list led by a URL renders as a file read, not a URL read without URL details", () => {
	const view = readPresenter.result?.(
		{
			content: [{ type: "text", text: "listing" }],
			details: { displayReadTargets: ["https://example.com", "src/a.ts"] },
		},
		STATE,
		{ path: "https://example.com;src/a.ts" },
	);
	expect(view?.term?.look).toBe("read");
});

test("a URL read without details still renders as a URL read", () => {
	const view = readPresenter.result?.(
		{ content: [{ type: "text", text: "Error: fetch failed" }], isError: true },
		STATE,
		{ path: "https://example.com" },
	);
	expect(view?.term?.look).toBe("read-url");
});

const fileUrl = (file: string) => url.pathToFileURL(path.resolve(file)).href;

test.each([
	["a question containing a slash and time", "work/shot.png?q=Describe a/b, at 10:30", "work/shot.png"],
	["a line-like fragment in a jq filter", "data.json?q=.a[0]#L3", "data.json"],
	["a line range before the query", "src/a.rs:3-9?q=why", "src/a.rs"],
	["a line range after the query", "data/a.json?q=.items:7-9", "data/a.json"],
	["a selector before the query", "art/a.svg:img?q=what color", "art/a.svg"],
	["q after another parameter", "data/a.json?raw=1&q=.name", "data/a.json"],
	["the long name of q", "data/a.json?query=.name", "data/a.json"],
	["an output flag alone", "data/a.json?raw=1", "data/a.json"],
	["a page alone", "data/a.json?limit=5&offset=2", "data/a.json"],
])("a running read links to the file without its query: %s", (_name, target, file) => {
	const view = readPresenter.call?.({ path: target }, STATE);
	expect(view?.head?.target).toBe(target);
	expect(view?.head?.href).toBe(fileUrl(file));
	expect((view?.term as ReadTerm | undefined)?.link?.path).toBe(path.resolve(file));
});

test("a running read leaves other targets for the client to link", () => {
	for (const target of ["src/a.ts:7-9", "notes?draft.txt", "local://a.png?q=what is shown"])
		expect(readPresenter.call?.({ path: target }, STATE)?.head?.href).toBeUndefined();
});

test("the resolved file wins over the one the query target names", () => {
	const resolvedPath = path.resolve("notes?q=draft.txt");
	const view = readPresenter.result?.(
		{ content: [{ type: "text", text: "draft" }], details: { resolvedPath } },
		STATE,
		{
			path: "notes?q=draft.txt:7-9",
		},
	);
	expect(view?.head?.target).toBe("notes?q=draft.txt:7-9");
	expect(view?.head?.href).toBe(fileUrl(resolvedPath));
});
