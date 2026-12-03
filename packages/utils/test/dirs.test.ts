import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as nativePath from "@oh-my-pi/pi-natives/path";
import {
	__resetDirsFromEnvForTests,
	__resetProjectDirCacheForTests,
	directoryExists,
	directoryIsMissing,
	getBaseConfigRoot,
	getConfigDirName,
	getConfigRootDir,
	getLogPath,
	getPluginsDir,
	getProfileRootDir,
	getProjectDir,
	getTestTempDir,
	localDay,
	refreshDirsFromEnv,
	relativePathWithinNormalizedRoot,
	relativePathWithinRoot,
	resolveEquivalentPath,
	setProjectDir,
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
	it("names log files with the local day, matching the rotating sink", () => {
		// Local 2026-05-31 02:30: in UTC+8 the UTC day is still 2026-05-30, so a
		// toISOString()-derived name points at a file the local-day rotating
		// sink (logger/rotating-file.ts) never creates.
		const date = new Date(2026, 4, 31, 2, 30);
		expect(localDay(date)).toBe("2026-05-31");
		expect(path.basename(getLogPath(date, 123))).toBe("omp.2026-05-31.123.log");
	});

	it("keeps the local-day key under a forced non-UTC timezone", () => {
		// On a UTC runner `toISOString()` and the local day agree, so the
		// in-process assertion above cannot catch a revert there. Run the probe
		// in a UTC+8 child process, where the two days differ for this fixture.
		const probe = path.join(import.meta.dir, "fixtures", "local-day-probe.ts");
		const proc = Bun.spawnSync([process.execPath, probe], {
			env: { ...process.env, TZ: "Asia/Shanghai" },
			stdout: "pipe",
			stderr: "pipe",
		});
		if (proc.exitCode === 2) return; // TZ not honored on this platform
		if (proc.exitCode !== 0) console.error(proc.stderr.toString());
		expect(proc.exitCode).toBe(0);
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
			Object.defineProperty(process, "getuid", {
				value: () => 1001,
				configurable: true,
				writable: true,
			});
			expect(getTestTempDir("omp-test-logs")).toBe(path.join("/tmp/shared", "omp-test-logs-1001"));

			Object.defineProperty(process, "getuid", {
				value: undefined,
				configurable: true,
				writable: true,
			});
			expect(getTestTempDir("omp-test-logs")).toBe(path.join("/tmp/shared", "omp-test-logs-alice"));
		} finally {
			if (originalGetuid) {
				Object.defineProperty(process, "getuid", originalGetuid);
			} else {
				Reflect.deleteProperty(process, "getuid");
			}
		}
	});
});

describe("resolveEquivalentPath", () => {
	it("falls back to the lexical project path when realpath fails", () => {
		const inputPath = path.resolve("/sessions/link-project");
		const realpathSpy = vi.spyOn(fs, "realpathSync").mockImplementation((() => {
			const error = new Error("ENOENT: no such file or directory, realpath");
			(error as NodeJS.ErrnoException).code = "ENOENT";
			throw error;
		}) as unknown as typeof fs.realpathSync);

		expect(resolveEquivalentPath(inputPath)).toBe(inputPath);
		expect(realpathSpy).toHaveBeenCalledWith(inputPath);
	});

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
});

describe("absolute PI_CONFIG_DIR", () => {
	const original = process.env.PI_CONFIG_DIR;
	const originalOmpProfile = process.env.OMP_PROFILE;
	const originalPiProfile = process.env.PI_PROFILE;
	beforeEach(() => {
		// refreshDirsFromEnv() reuses the module-level active profile, so
		// isolate from the caller's OMP_PROFILE/PI_PROFILE (e.g. OMP_PROFILE=work
		// would otherwise append /profiles/work to every absolute assertion).
		delete process.env.OMP_PROFILE;
		delete process.env.PI_PROFILE;
		__resetDirsFromEnvForTests();
	});
	afterEach(() => {
		if (original === undefined) delete process.env.PI_CONFIG_DIR;
		else process.env.PI_CONFIG_DIR = original;
		if (originalOmpProfile === undefined) delete process.env.OMP_PROFILE;
		else process.env.OMP_PROFILE = originalOmpProfile;
		if (originalPiProfile === undefined) delete process.env.PI_PROFILE;
		else process.env.PI_PROFILE = originalPiProfile;
		__resetDirsFromEnvForTests();
	});

	it("uses an absolute PI_CONFIG_DIR as-is instead of joining it onto home", () => {
		const abs = path.join(os.tmpdir(), "omp-config-abs");
		process.env.PI_CONFIG_DIR = abs;
		refreshDirsFromEnv();
		expect(getBaseConfigRoot()).toBe(path.normalize(abs));
		expect(getConfigRootDir()).toBe(path.normalize(abs));
		expect(getProfileRootDir("work")).toBe(path.join(path.normalize(abs), "profiles", "work"));
	});

	it("normalizes a trailing slash on an absolute PI_CONFIG_DIR", () => {
		const abs = path.join(os.tmpdir(), "omp-config-abs") + path.sep;
		process.env.PI_CONFIG_DIR = abs;
		expect(getBaseConfigRoot()).toBe(path.normalize(abs));
	});

	it("keeps resolving a bare name against home", () => {
		process.env.PI_CONFIG_DIR = ".omp-custom-name";
		refreshDirsFromEnv();
		expect(getBaseConfigRoot()).toBe(path.join(os.homedir(), ".omp-custom-name"));
		expect(getConfigRootDir()).toBe(path.join(os.homedir(), ".omp-custom-name"));
	});

	it("joins a relative PI_CONFIG_DIR onto home", () => {
		// Consumer anchor for tilde expansion's relative passthrough:
		// a relative value must survive expansion untouched so the
		// home-join below receives it verbatim (no home injection).
		process.env.PI_CONFIG_DIR = "rel/omp-custom-name";
		refreshDirsFromEnv();
		expect(getBaseConfigRoot()).toBe(path.join(os.homedir(), "rel", "omp-custom-name"));
	});

	it("expands a leading ~ against home", () => {
		process.env.PI_CONFIG_DIR = "~/omp-custom-name";
		expect(getBaseConfigRoot()).toBe(path.join(os.homedir(), "omp-custom-name"));
		expect(getConfigDirName()).toBe("~/omp-custom-name");
	});

	it("expands ~user/ against that user's home", () => {
		process.env.PI_CONFIG_DIR = "~otheruser/omp";
		expect(getBaseConfigRoot()).toBe(path.join(path.dirname(os.homedir()), "otheruser", "omp"));
	});

	it("leaves a bare ~name literal", () => {
		process.env.PI_CONFIG_DIR = "~foo.txt";
		expect(getBaseConfigRoot()).toBe(path.join(os.homedir(), "~foo.txt"));
	});

	it("ignores the home override in getPluginsDir when PI_CONFIG_DIR is absolute", () => {
		const abs = path.join(os.tmpdir(), "omp-config-abs");
		process.env.PI_CONFIG_DIR = abs;
		expect(getPluginsDir(path.join(os.tmpdir(), "some-other-home"))).toBe(path.join(path.normalize(abs), "plugins"));
	});

	it("keeps joining the home override in getPluginsDir for a bare name", () => {
		process.env.PI_CONFIG_DIR = ".omp-custom-name";
		const home = path.join(os.tmpdir(), "some-other-home");
		expect(getPluginsDir(home)).toBe(path.join(home, ".omp-custom-name", "plugins"));
	});

	it("expands ~/ against the supplied home in getPluginsDir", () => {
		// A non-default home must win over os.homedir() for ~/ values too,
		// or isolated-home callers enumerate the real user's plugin root.
		process.env.PI_CONFIG_DIR = "~/omp-state";
		const home = path.join(os.tmpdir(), "some-other-home");
		expect(getPluginsDir(home)).toBe(path.join(home, "omp-state", "plugins"));
	});
});
