import { describe, expect, it } from "bun:test";
import { splitPathAndSel } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { parseLineRangeChunk, parseLineRanges } from "@oh-my-pi/pi-coding-agent/tools/line-ranges";
import { isFilesystemSourcePath, normalizeWindowsDriveAliasPath } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";

describe("`..` range selector alias", () => {
	it("parses `N..M` and `N..` exactly like `N-M` and `N-`, mixable across chunks and peelable off a path", () => {
		expect(parseLineRangeChunk("2724..2727")).toEqual({ startLine: 2724, endLine: 2727 });
		expect(parseLineRangeChunk("301..")).toEqual(parseLineRangeChunk("301-"));
		expect(parseLineRanges("3-5,20..22")).toEqual([
			{ startLine: 3, endLine: 5 },
			{ startLine: 20, endLine: 22 },
		]);
		expect(() => parseLineRangeChunk("2727..2724")).toThrow(ToolError);
		// The path splitter peels `:N..M` but not a `..` path segment.
		expect(splitPathAndSel("src/Editor.ts:2724..2727")).toEqual({ path: "src/Editor.ts", sel: "2724..2727" });
		expect(splitPathAndSel("foo:../bar.ts")).toEqual({ path: "foo:../bar.ts" });
	});
});

it.each([
	["/tmp/tools/systemd.ts", true],
	["C:\\repo\\.omp\\tools\\systemd.ts", true],
	["C:/.omp/tools/systemd.ts", true],
	["\\\\server\\share\\.omp\\tools\\systemd.ts", true],
	["//server/share/.omp/tools/systemd.ts", true],
	["systemd.ts", false],
	["<extension:systemd>", false],
	["mcp:gog", false],
])("isFilesystemSourcePath(%p) is %p", (input, expected) => {
	expect(isFilesystemSourcePath(input)).toBe(expected);
});

const WSL = { WSL_DISTRO_NAME: "Ubuntu" } as NodeJS.ProcessEnv;
it.each<[string, NodeJS.Platform, NodeJS.ProcessEnv | undefined, string]>([
	// MSYS and WSL mount roots on Windows
	["/c", "win32", undefined, "C:\\"],
	["/d/project/app", "win32", undefined, "D:\\project\\app"],
	["/D/project", "win32", undefined, "D:\\project"],
	["/mnt/d/project", "win32", undefined, "D:\\project"],
	["/MNT/c", "win32", undefined, "C:\\"],
	// non-drive paths and non-Windows platforms stay unchanged
	["/dev/null", "win32", undefined, "/dev/null"],
	["/mnt/data", "win32", undefined, "/mnt/data"],
	["/d/project", "linux", undefined, "/d/project"],
	["\\d\\logs", "win32", undefined, "\\d\\logs"],
	// Windows drive paths map to /mnt under WSL (#10426), but not on plain linux
	["C:\\Users\\MyUser\\Pictures\\MyPic.jpg", "linux", WSL, "/mnt/c/Users/MyUser/Pictures/MyPic.jpg"],
	["D:/data/report.png", "linux", WSL, "/mnt/d/data/report.png"],
	["C:\\", "linux", WSL, "/mnt/c"],
	["C:\\Users\\me\\pic.png", "linux", {} as NodeJS.ProcessEnv, "C:\\Users\\me\\pic.png"],
	["/home/me/pic.png", "linux", { WSL_INTEROP: "/run/x" } as NodeJS.ProcessEnv, "/home/me/pic.png"],
])("normalizeWindowsDriveAliasPath(%p, %p, %p) → %p", (input, platform, env, expected) => {
	expect(normalizeWindowsDriveAliasPath(input, platform, env)).toBe(expected);
});

const TEMP = "C:\\Users\\me\\AppData\\Local\\Temp";
it.each<[string, NodeJS.Platform, string]>([
	// `/tmp` names the system temp dir on Windows, as it does in the shell
	["/tmp", "win32", TEMP],
	["/tmp/out/a.txt", "win32", `${TEMP}\\out\\a.txt`],
	["/tmp/../tmp/a.txt", "win32", `${TEMP}\\a.txt`],
	// lookalikes, escapes, UNC, and other platforms stay unchanged
	["/tmpfoo/a.txt", "win32", "/tmpfoo/a.txt"],
	["/var/tmp/a.txt", "win32", "/var/tmp/a.txt"],
	["/tmp/../etc/a.txt", "win32", "/tmp/../etc/a.txt"],
	["//tmp/a.txt", "win32", "//tmp/a.txt"],
	["/tmp/a.txt", "linux", "/tmp/a.txt"],
])("normalizeWindowsDriveAliasPath(%p, %p) with a temp dir → %p", (input, platform, expected) => {
	expect(normalizeWindowsDriveAliasPath(input, platform, {}, () => TEMP)).toBe(expected);
});
