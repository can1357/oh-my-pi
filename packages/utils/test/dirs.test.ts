import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as nativePath from "@oh-my-pi/pi-natives/path";
import {
	__resetProjectDirCacheForTests,
	directoryExists,
	directoryIsMissing,
	getProjectDir,
	getTestTempDir,
	relativePathWithinNormalizedRoot,
	relativePathWithinRoot,
	resolveEquivalentPath,
	setProjectDir,
	standardizeProjectPath,
} from "@oh-my-pi/pi-utils/dirs";

const originalProjectDir = fs.realpathSync(process.cwd()).replace(/^\/private(?=\/)/, "");

afterEach(() => {
	vi.restoreAllMocks();
	setProjectDir(originalProjectDir);
});
describe("project directory state", () => {
	it("enters an accessible fallback when process.cwd fails", () => {
		__resetProjectDirCacheForTests();
		const originalPwd = process.env.PWD;
		const cwd = spyOn(process, "cwd").mockImplementation(() => {
			throw new Error("cwd unavailable");
		});
		process.env.PWD = os.tmpdir();
		try {
			getProjectDir();
			cwd.mockRestore();
			expect(fs.realpathSync(process.cwd())).toBe(fs.realpathSync(getProjectDir()));
		} finally {
			cwd.mockRestore();
			if (originalPwd === undefined) delete process.env.PWD;
			else process.env.PWD = originalPwd;
		}
	});

	it.skipIf(process.platform !== "win32")(
		"surfaces a native path-expansion failure instead of relocating the process",
		() => {
			__resetProjectDirCacheForTests();
			const before = process.cwd();
			spyOn(nativePath, "expandWindowsLongPath").mockImplementation(() => {
				throw new Error("stale addon");
			});
			expect(() => getProjectDir()).toThrow("stale addon");
			expect(process.cwd()).toBe(before);
		},
	);

	it("keeps forgiving probe defaults and propagates denied stat in strict mode", async () => {
		const stat = spyOn(fs.promises, "stat").mockRejectedValue(
			Object.assign(new Error("operation not permitted"), { code: "EACCES" }),
		);
		try {
			const blocked = path.join(os.tmpdir(), "blocked");
			for (const probe of [directoryExists, directoryIsMissing]) {
				expect(await probe(blocked)).toBe(false);
				await expect(probe(blocked, { strict: true })).rejects.toMatchObject({ code: "EACCES" });
			}
		} finally {
			stat.mockRestore();
		}
	});

	it("treats a child whose name starts with two dots as inside, and a parent or sibling as outside", () => {
		const root = path.resolve("containment-root");
		expect(relativePathWithinNormalizedRoot(root, path.join(root, "..hidden", "file"))).toBe(
			path.join("..hidden", "file"),
		);
		expect(relativePathWithinNormalizedRoot(root, root)).toBe("");
		expect(relativePathWithinNormalizedRoot(root, path.dirname(root))).toBeNull();
		expect(relativePathWithinNormalizedRoot(root, path.join(root, "..", "sibling"))).toBeNull();
	});

	it("normalizes each containment operand only once", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dirs-containment-"));
		const candidate = path.join(root, "child");
		fs.mkdirSync(candidate);
		const realpath = spyOn(fs, "realpathSync");
		try {
			expect(relativePathWithinRoot(root, candidate)).toBe("child");
			expect(realpath).toHaveBeenCalledTimes(2);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps the previous directory when chdir fails", () => {
		const chdir = spyOn(process, "chdir").mockImplementation(() => {
			throw new Error("operation not permitted");
		});

		expect(() => setProjectDir("/blocked/project")).toThrow("operation not permitted");
		expect(getProjectDir()).toBe(originalProjectDir);
		chdir.mockRestore();
	});
});

describe("dated log path", () => {
	it("keeps the local-day key under a forced non-UTC timezone", () => {
		const probe = path.join(import.meta.dir, "fixtures", "local-day-probe.ts");
		const proc = Bun.spawnSync([process.execPath, probe], {
			env: { ...process.env, TZ: "Asia/Shanghai" },
			stdout: "pipe",
			stderr: "pipe",
		});
		if (proc.exitCode === 2) return; // TZ not honored on this platform
		expect(proc.exitCode, proc.stderr.toString()).toBe(0);
	});
});

describe("getTestTempDir", () => {
	it("scopes temp directories by numeric uid when available and falls back to username on platforms without getuid", () => {
		const originalGetuid = Object.getOwnPropertyDescriptor(process, "getuid");
		spyOn(os, "tmpdir").mockReturnValue("/tmp/shared");
		spyOn(os, "userInfo").mockReturnValue({
			username: "alice",
			uid: -1,
			gid: -1,
			shell: null,
			homedir: "/Users/alice",
		});
		try {
			for (const [getuid, suffix] of [
				[() => 1001, "1001"],
				[undefined, "alice"],
			] as const) {
				Object.defineProperty(process, "getuid", { value: getuid, configurable: true, writable: true });
				expect(getTestTempDir("omp-test-logs")).toBe(path.join("/tmp/shared", `omp-test-logs-${suffix}`));
			}
		} finally {
			if (originalGetuid) {
				Object.defineProperty(process, "getuid", originalGetuid);
			} else {
				Reflect.deleteProperty(process, "getuid");
			}
		}
	});
});

describe("standardizeProjectPath", () => {
	// macOS: /tmp, /var and /etc are links into /private, /Users is a directory of its own (and /private/Users is no alias of it).
	const macosRealpath = (p: string): string => {
		if (p.startsWith("/private/") || p.startsWith("/Users/")) return p;
		if (/^\/(tmp|var|etc)(\/|$)/.test(p)) return `/private${p}`;
		throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${p}'`), { code: "ENOENT" });
	};
	const standInForMacosRealpath = () =>
		spyOn(fs, "realpathSync").mockImplementation(((p: fs.PathLike) =>
			macosRealpath(String(p))) as typeof fs.realpathSync);

	it("writes a macOS /private alias the way getProjectDir spells the process directory", () => {
		standInForMacosRealpath();
		// A repository records the resolved path of its checkout; a session in the checkout is in the alias.
		expect(standardizeProjectPath("/private/tmp/app", "darwin")).toBe("/tmp/app");
		expect(standardizeProjectPath("/private/var/folders/ab/T/app", "darwin")).toBe("/var/folders/ab/T/app");
		// Only when both spellings are one place: /private/Users and /Users are two, and /missing does not exist.
		expect(standardizeProjectPath("/private/Users/me/app", "darwin")).toBe("/private/Users/me/app");
		expect(standardizeProjectPath("/private/missing/app", "darwin")).toBe("/private/missing/app");
		expect(standardizeProjectPath("/tmp/app", "darwin")).toBe("/tmp/app");
	});

	it("applies the rule of the platform it is given, whatever the host is", () => {
		standInForMacosRealpath();
		spyOn(nativePath, "expandWindowsLongPath").mockImplementation(input =>
			input.replaceAll("ADMINI~1", "Administrator"),
		);
		// Linux keeps the spelling: a symlinked path is a path of its own, and so is /private/tmp.
		expect(standardizeProjectPath("/private/tmp/app", "linux")).toBe("/private/tmp/app");
		expect(standardizeProjectPath("C:\\Users\\ADMINI~1\\app", "win32")).toBe("C:\\Users\\Administrator\\app");
	});
});

describe("resolveEquivalentPath", () => {
	it("resolves a missing path through its deepest existing ancestor only when asked", () => {
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-through-missing-"));
		try {
			const real = path.join(temp, "real");
			const link = path.join(temp, "link");
			fs.mkdirSync(real);
			try {
				fs.symlinkSync(real, link, "junction");
			} catch {
				return; // Symlinks unavailable on this host.
			}
			const missing = path.join(link, "sub", "new.ts");
			expect(resolveEquivalentPath(missing)).toBe(missing);
			expect(resolveEquivalentPath(missing, { throughMissing: true })).toBe(
				path.join(fs.realpathSync(real), "sub", "new.ts"),
			);
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
	});

	it("expands Windows 8.3 aliases of existing paths, including the ancestor of a missing one", () => {
		const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-dirs-83-")));
		try {
			const shortTemp = path.join(temp, "ADMINI~1", "Temp");
			const longTemp = path.join(temp, "Administrator", "Temp");
			fs.mkdirSync(shortTemp, { recursive: true });
			// GetLongPathNameW stand-in: the alias exists on disk here, so realpath keeps its spelling.
			spyOn(nativePath, "expandWindowsLongPath").mockImplementation(input =>
				input.replaceAll("ADMINI~1", "Administrator"),
			);
			expect(resolveEquivalentPath(shortTemp)).toBe(longTemp);
			expect(resolveEquivalentPath(path.join(shortTemp, "sub", "new.ts"), { throughMissing: true })).toBe(
				path.join(longTemp, "sub", "new.ts"),
			);
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
	});
});

describe.skipIf(process.platform !== "win32")("resolveEquivalentPath extended-length prefix", () => {
	it("resolves drive and UNC spellings like the plain path and keeps other device paths rooted", () => {
		const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-extlen-")));
		try {
			expect(resolveEquivalentPath(`\\\\?\\${temp}`)).toBe(resolveEquivalentPath(temp));
			expect(resolveEquivalentPath("\\\\?\\unc\\server\\share\\x")).toBe("\\\\server\\share\\x");
			// No plain spelling: stripping would make it relative to the cwd.
			const volume = "\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\x";
			expect(resolveEquivalentPath(volume).startsWith("\\\\?\\Volume{")).toBe(true);
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
	});
});
