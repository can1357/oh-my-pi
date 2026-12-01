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

	it("expands Windows 8.3 aliases after realpath so short and long spellings match", () => {
		const shortTemp = path.join("/Users", "ADMINI~1", "AppData", "Local", "Temp");
		const longTemp = path.join("/Users", "Administrator", "AppData", "Local", "Temp");
		const missingShort = path.join(shortTemp, "sub", "new.ts");
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		spyOn(nativePath, "expandWindowsLongPath").mockImplementation(input =>
			input.replaceAll("ADMINI~1", "Administrator"),
		);
		try {
			expect(resolveEquivalentPath(shortTemp)).toBe(longTemp);
			expect(resolveEquivalentPath(longTemp)).toBe(longTemp);
			expect(resolveEquivalentPath(missingShort)).toBe(path.join(longTemp, "sub", "new.ts"));
			expect(resolveEquivalentPath(missingShort, { throughMissing: true })).toBe(
				path.join(longTemp, "sub", "new.ts"),
			);
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
			else Reflect.deleteProperty(process, "platform");
		}
	});
});
