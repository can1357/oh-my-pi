import { describe, expect, it } from "bun:test";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { extractFileOpsFromMessage, isAlternateFormReadSelector, stripReadSelector } from "../src/compaction/utils";
import { createAssistantMessage } from "./helpers";

const call = (name: string, path: string) => ({
	type: "toolCall" as const,
	id: `${name}-${path}`,
	name,
	arguments: { path },
});

/** Extracts file ops from one assistant message issuing `calls` ([tool, path] pairs). */
function fileListsOf(...calls: [string, string][]) {
	const fileOps = snapcompact.createFileOps();
	extractFileOpsFromMessage(createAssistantMessage(calls.map(([name, path]) => call(name, path))), fileOps);
	return { fileOps, ...snapcompact.computeFileLists(fileOps) };
}

describe("stripReadSelector", () => {
	it.each([
		...[
			"50",
			"50-",
			"50-200",
			"50+150",
			"5-16,960-973",
			"2724..2727",
			"raw",
			"conflicts",
			"100-170:raw",
			"raw:2-4",
			"-60",
			"1-12,-15",
			"raw:-60",
			"-60:raw",
			"img",
			"1-3:raw,9:raw",
			"20:40,85:100",
		].map(selector => [`src/foo.ts:${selector}`, "src/foo.ts"]),
		// Archive members keep their path; only the trailing selector goes.
		["archive.zip:dir/file.ts:50-60", "archive.zip:dir/file.ts"],
		// Non-selector colons stay.
		...["archive.zip:dir/file.ts", "db.sqlite:users", "local://ctx.md", "https://example.com/page", "src/foo.ts"].map(
			path => [path, path],
		),
	])("%s → %s", (input, expected) => {
		expect(stripReadSelector(input)).toBe(expected);
	});
});

describe("isAlternateFormReadSelector", () => {
	it.each([
		["raw", true],
		["conflicts", true],
		["img", true],
		["1-50:raw", true],
		["raw:1-50", true],
		["-60", false],
		["50-200", false],
		["5-16,960-973", false],
	])("%s → %s", (sel, expected) => {
		expect(isAlternateFormReadSelector(sel)).toBe(expected);
	});
});

describe("extractFileOpsFromMessage", () => {
	it("dedupes the same file read through different selectors to one entry", () => {
		const { fileOps } = fileListsOf(
			["read", "docs/compaction.md:100-170:raw"],
			["read", "docs/compaction.md:8-16,128-139,384-388"],
			["read", "docs/compaction.md:raw"],
			["read", "docs/compaction.md"],
		);
		expect([...fileOps.read]).toEqual(["docs/compaction.md"]);
	});

	it("matches selector-suffixed reads against modified paths", () => {
		const { readFiles, modifiedFiles } = fileListsOf(["read", "src/login.ts:30-80"], ["write", "src/login.ts"]);
		expect(readFiles).toEqual([]);
		expect(modifiedFiles).toEqual(["src/login.ts"]);
	});

	it("skips internal URLs and web URLs so they never enter <files>", () => {
		const { readFiles, modifiedFiles } = fileListsOf(
			["read", "src/keep.ts"],
			["read", "local://ctx.md"],
			["read", "https://example.com/page"],
			["write", "conflict://1"],
			["write", "conflict://*"],
			// Tolerated `<file>:conflict://N` prefix typo form the write tool accepts.
			["write", "src/login.ts:conflict://3"],
			["edit", "agent://abc"],
		);
		expect(readFiles).toEqual(["src/keep.ts"]);
		expect(modifiedFiles).toEqual([]);
	});
});
