import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { readPathCandidates } from "../../src/tools/path-utils";

const resolveWin32 = (filePath: string) => path.win32.resolve("C:\\work", filePath);
const resolvePosix = (filePath: string) => path.posix.resolve("/work", filePath);

describe("readPathCandidates shell-unescaped fallback", () => {
	test.each([
		["C:\\\\Photos\\\\My\\ Shot.png", "C:\\Photos\\My\\ Shot.png", "C:\\Photos\\My Shot.png"],
		["C:\\\\Photos\\\\a\\,b.png", "C:\\Photos\\a\\,b.png", "C:\\Photos\\a,b.png"],
		// Four leading `\` are a drive-relative root to Windows, not a UNC one.
		[
			"\\\\\\\\server\\\\share\\\\My\\ Shot.png",
			"C:\\server\\share\\My\\ Shot.png",
			"\\\\server\\share\\My Shot.png",
		],
		[".\\\\shots\\\\My\\ Shot.png", "C:\\work\\shots\\My\\ Shot.png", "C:\\work\\shots\\My Shot.png"],
		["C:/shots/image\\,\\ 1.png", "C:\\shots\\image\\,\\ 1.png", "C:\\shots\\image, 1.png"],
	])("on Windows tries %s as %s, then %s", (pasted, literal, unescaped) => {
		expect([...readPathCandidates(pasted, resolveWin32)].slice(0, 2)).toEqual([literal, unescaped]);
	});

	test.each([
		"C:\\Photos\\#2026\\shot.png",
		"C:\\Photos\\(old)\\shot.png",
		"\\\\server\\share\\(old)\\shot.png",
		".\\shots\\,draft\\image.png",
	])("on Windows never unescapes the separators of %s", windowsPath => {
		expect([...readPathCandidates(windowsPath, resolveWin32)]).toEqual([resolveWin32(windowsPath)]);
	});

	test.each([
		["/tmp/Shot\\ 2026-12-02\\,\\ at\\ 1.28.04\\ PM.png", "/tmp/Shot 2026-12-02, at 1.28.04 PM.png"],
		["Shot\\ 1\\,\\ draft.png", "/work/Shot 1, draft.png"],
	])("on POSIX tries %s literally, then as %s", (pasted, unescaped) => {
		expect([...readPathCandidates(pasted, resolvePosix)].slice(0, 2)).toEqual([resolvePosix(pasted), unescaped]);
	});
});
