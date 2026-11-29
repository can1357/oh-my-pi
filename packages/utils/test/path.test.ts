import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	expandTilde,
	expandTildeSlash,
	isFullyQualifiedPath,
	stripWindowsExtendedLengthPathPrefix,
	windowsPathToWslMount,
} from "../src/path";

describe("stripWindowsExtendedLengthPathPrefix", () => {
	it("removes drive and UNC extended-length prefixes on Windows", () => {
		expect(stripWindowsExtendedLengthPathPrefix("\\\\?\\C:\\Users\\Shi Xin\\omp.exe", "win32")).toBe(
			"C:\\Users\\Shi Xin\\omp.exe",
		);
		expect(stripWindowsExtendedLengthPathPrefix("\\\\?\\UNC\\server\\share\\omp.exe", "win32")).toBe(
			"\\\\server\\share\\omp.exe",
		);
	});

	it("leaves non-Windows paths unchanged", () => {
		const path = "\\\\?\\C:\\Users\\Shi Xin\\omp.exe";
		expect(stripWindowsExtendedLengthPathPrefix(path, "linux")).toBe(path);
	});
});

describe("windowsPathToWslMount", () => {
	it("clamps parent traversal at the Windows drive root", () => {
		expect(windowsPathToWslMount("C:\\..\\Windows\\x")).toBe("/mnt/c/Windows/x");
	});

	it("rejects paths without an absolute Windows drive", () => {
		expect(windowsPathToWslMount("/home/me/file.txt")).toBeUndefined();
	});
});

describe("isFullyQualifiedPath", () => {
	it("identifies fully qualified Windows paths across platforms", () => {
		expect(isFullyQualifiedPath("C:\\omp\\bin\\omp.exe", "win32")).toBe(true);
		expect(isFullyQualifiedPath("c:/omp/bin/omp.exe", "win32")).toBe(true);
		expect(isFullyQualifiedPath("\\\\server\\share\\omp.exe", "win32")).toBe(true);
		expect(isFullyQualifiedPath("//server/share/omp.exe", "win32")).toBe(true);
		expect(isFullyQualifiedPath("C:omp", "win32")).toBe(false);
		expect(isFullyQualifiedPath(".\\omp", "win32")).toBe(false);
		expect(isFullyQualifiedPath("\\bin\\omp", "win32")).toBe(false);
		expect(isFullyQualifiedPath("/bin/omp", "win32")).toBe(false);
		expect(isFullyQualifiedPath("//", "win32")).toBe(false);
		expect(isFullyQualifiedPath("\\\\", "win32")).toBe(false);
	});

	it("identifies absolute POSIX paths", () => {
		expect(isFullyQualifiedPath("/usr/local/bin/omp", "darwin")).toBe(true);
		expect(isFullyQualifiedPath("/usr/local/bin/omp", "linux")).toBe(true);
		expect(isFullyQualifiedPath("./omp", "darwin")).toBe(false);
		expect(isFullyQualifiedPath("omp", "linux")).toBe(false);
	});
});

describe("expandTilde", () => {
	// Explicit home keeps the contract hermetic.
	const home = "/home/tester";

	it("expands a bare ~ to home", () => {
		expect(expandTilde("~", home)).toBe(home);
	});

	it("expands ~/ segments under home", () => {
		expect(expandTilde("~/a/b", home)).toBe(`${home}/a/b`);
	});

	it("passes absolute and relative paths through", () => {
		expect(expandTilde("/abs/path", home)).toBe("/abs/path");
		expect(expandTilde("rel/path", home)).toBe("rel/path");
	});

	it("expands ~user/ against that user's home", () => {
		expect(expandTilde("~bob/foo", home)).toBe(path.join(path.dirname(home), "bob", "foo"));
	});

	it("leaves a bare ~name literal", () => {
		expect(expandTilde("~foo.txt", home)).toBe("~foo.txt");
	});
});

describe("expandTildeSlash", () => {
	const home = "/home/tester";

	it("expands ~/ and normalizes ..", () => {
		expect(expandTildeSlash("~/a/b", home)).toBe(path.join(home, "a", "b"));
		expect(expandTildeSlash("~/missing/../docs", home)).toBe(path.join(home, "docs"));
	});

	it("expands a lone ~ only when bare is set", () => {
		expect(expandTildeSlash("~", home)).toBe("~");
		expect(expandTildeSlash("~", home, { bare: true })).toBe(home);
	});

	it("expands ~user/ against that user's home, with or without bare", () => {
		expect(expandTildeSlash("~bob/foo", home)).toBe(path.join(path.dirname(home), "bob", "foo"));
		expect(expandTildeSlash("~bob/foo", home, { bare: true })).toBe(path.join(path.dirname(home), "bob", "foo"));
	});

	it("leaves bare ~name, backslashes, and plain paths literal", () => {
		expect(expandTildeSlash("~foo.txt", home, { bare: true })).toBe("~foo.txt");
		expect(expandTildeSlash("~\\scratch", home, { bare: true })).toBe("~\\scratch");
		expect(expandTildeSlash("/abs", home, { bare: true })).toBe("/abs");
		expect(expandTildeSlash("rel", home, { bare: true })).toBe("rel");
	});
});
