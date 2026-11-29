import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	expandTilde,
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
	// Explicit home keeps the contract hermetic; every tilde call site
	// delegates to this helper, so one block covers the unification.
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
		expect(expandTilde("", home)).toBe("");
	});

	it("resolves a ~name prefix under home", () => {
		// Documents current behavior (no real ~otheruser lookup): PR #21001
		// normalized every call site onto this branch.
		expect(expandTilde("~name/dir", home)).toBe(path.join(home, "name/dir"));
	});
});
