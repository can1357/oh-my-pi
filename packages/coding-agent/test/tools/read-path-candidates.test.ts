import { describe, expect, test } from "bun:test";
import { readPathCandidates } from "../../src/tools/path-utils";

describe("readPathCandidates shell-unescaped fallback", () => {
	test.each([
		["C:\\\\Photos\\\\My\\ Shot.png", "C:\\Photos\\My Shot.png"],
		["C:\\\\Photos\\\\a\\,b.png", "C:\\Photos\\a,b.png"],
		["\\\\\\\\server\\\\share\\\\My\\ Shot.png", "\\\\server\\share\\My Shot.png"],
		["C:/shots/image\\,\\ 1.png", "C:/shots/image, 1.png"],
		["/tmp/Shot\\ 2026-12-02\\,\\ at\\ 1.28.04\\ PM.png", "/tmp/Shot 2026-12-02, at 1.28.04 PM.png"],
	])("tries %s literally, then its shell-unescaped form", (pasted, unescaped) => {
		expect([...readPathCandidates(pasted)].slice(0, 2)).toEqual([pasted, unescaped]);
	});

	test.each(["C:\\Photos\\#2026\\shot.png", "C:\\Photos\\(old)\\shot.png", "\\\\server\\share\\(old)\\shot.png"])(
		"never unescapes the separators of %s",
		windowsPath => {
			expect([...readPathCandidates(windowsPath)]).toEqual([windowsPath]);
		},
	);
});
