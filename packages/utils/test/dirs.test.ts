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
	isUnresolvableEquivalentPath,
	resolveEquivalentPath,
	setProjectDir,
	UNRESOLVABLE_EQUIVALENT_PATH,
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
	/** A symlink chain `realpath` cannot follow because its final target does not exist yet. */
	function dangling(temp: string): { secret: string; link: string; target: string } | undefined {
		const secret = path.join(temp, "secret");
		fs.mkdirSync(secret);
		const link = path.join(temp, "out");
		const target = path.join(secret, "new.txt");
		try {
			fs.symlinkSync(target, link);
		} catch {
			return undefined; // Symlinks unavailable on this host.
		}
		return { secret, link, target };
	}

	it("follows a dangling symlink to the path a write would create, not the link's own name", () => {
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dangling-link-"));
		try {
			const made = dangling(temp);
			if (!made) return;
			const { secret, link, target } = made;
			const resolved = resolveEquivalentPath(link, { throughMissing: true });
			expect(resolved).toBe(path.join(fs.realpathSync(secret), "new.txt"));
			expect(resolved).not.toBe(path.resolve(link));
			// The same shape without the link: a missing file under a real directory keeps its suffix.
			expect(resolveEquivalentPath(target, { throughMissing: true })).toBe(resolved);
			// Without `throughMissing` the path does not exist, so it stays lexical.
			expect(resolveEquivalentPath(link)).toBe(path.resolve(link));
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
	});

	it("resolves a dangling symlink's relative target against the link's parent", () => {
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dangling-relative-"));
		try {
			const secret = path.join(temp, "secret");
			fs.mkdirSync(secret);
			const link = path.join(temp, "out");
			try {
				fs.symlinkSync(path.join("secret", "new.txt"), link);
			} catch {
				return;
			}
			expect(resolveEquivalentPath(link, { throughMissing: true })).toBe(
				path.join(fs.realpathSync(secret), "new.txt"),
			);
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")("preserves a backslash in a dangling symlink target filename", () => {
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dangling-backslash-"));
		try {
			const filename = "part\\name.txt";
			const link = path.join(temp, "link");
			fs.symlinkSync(filename, link);
			expect(resolveEquivalentPath(link, { throughMissing: true })).toBe(path.join(fs.realpathSync(temp), filename));
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
	});

	it("follows a symlink whose target climbs back through another symlink", () => {
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dangling-dotdot-"));
		try {
			const secret = path.join(temp, "secret");
			const ws = path.join(temp, "ws");
			fs.mkdirSync(secret);
			fs.mkdirSync(ws);
			const link = path.join(ws, "back");
			try {
				// `sec` is a directory link, so the `..` is resolved after it is followed, not before.
				fs.symlinkSync(`..${path.sep}secret`, path.join(ws, "sec"));
				// Not `path.join`: it cancels `..` before the link is created, and the `..` is the point.
				fs.symlinkSync(`sec${path.sep}..${path.sep}secret${path.sep}back.txt`, link);
			} catch {
				return;
			}
			expect(resolveEquivalentPath(link, { throughMissing: true })).toBe(
				path.join(fs.realpathSync(secret), "back.txt"),
			);
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
	});

	it("follows a chain of dangling symlinks to the file a write would create", () => {
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dangling-chain-"));
		try {
			const secret = path.join(temp, "secret");
			fs.mkdirSync(secret);
			const inner = path.join(temp, "inner");
			const outer = path.join(temp, "outer");
			try {
				fs.symlinkSync(path.join(secret, "new.txt"), inner);
				fs.symlinkSync(inner, outer);
			} catch {
				return;
			}
			expect(resolveEquivalentPath(outer, { throughMissing: true })).toBe(
				path.join(fs.realpathSync(secret), "new.txt"),
			);
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
	});

	it("does not invent a destination past a symlink whose target directory does not exist", () => {
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dangling-deep-"));
		try {
			const secret = path.join(temp, "secret");
			fs.mkdirSync(secret);
			const link = path.join(temp, "twomiss");
			try {
				// `secret/no` does not exist, so `open` fails with ENOENT and creates nothing.
				fs.symlinkSync(path.join(secret, "no", "such.txt"), link);
			} catch {
				return;
			}
			const resolved = resolveEquivalentPath(link, { throughMissing: true });
			expect(isUnresolvableEquivalentPath(resolved) && resolved.cause).toBe("missing-parent");
			expect(resolved).not.toBe(UNRESOLVABLE_EQUIVALENT_PATH);
			expect(resolved).not.toBe(path.join(fs.realpathSync(secret), "no", "such.txt"));
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
	});

	it("does not report a symlink cycle as the link's own lexical path", () => {
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-symlink-cycle-"));
		try {
			const a = path.join(temp, "a");
			const b = path.join(temp, "b");
			try {
				fs.symlinkSync("b", a);
				fs.symlinkSync("a", b);
			} catch {
				return;
			}
			const resolved = resolveEquivalentPath(a, { throughMissing: true });
			expect(resolved).toBe(UNRESOLVABLE_EQUIVALENT_PATH);
			expect(isUnresolvableEquivalentPath(resolved) && resolved.cause).toBe("cycle");
			expect(resolved).not.toBe(path.resolve(a));
			expect(resolved).not.toBe(path.resolve(b));
			// The sentinel is not a path: resolving its text would cancel the `..` segments.
			expect(String(resolved)).not.toBe(path.resolve(String(resolved)));
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
	});

	it("keeps a symlink-free missing suffix however many components it has", () => {
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-deep-missing-"));
		try {
			const real = path.join(temp, "real");
			fs.mkdirSync(real);
			const suffix = Array.from({ length: 41 }, (_, index) => `m${index}`);
			const missing = path.join(real, ...suffix);
			expect(resolveEquivalentPath(missing, { throughMissing: true })).toBe(
				path.join(fs.realpathSync(real), ...suffix),
			);
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
	});

	it("names a link that runs past a missing directory without calling it a cycle", () => {
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-dangling-cause-"));
		try {
			const secret = path.join(temp, "secret");
			fs.mkdirSync(secret);
			const link = path.join(temp, "twomiss");
			try {
				fs.symlinkSync(path.join(secret, "no", "such.txt"), link);
			} catch {
				return;
			}
			const resolved = resolveEquivalentPath(link, { throughMissing: true });
			expect(isUnresolvableEquivalentPath(resolved) && resolved.cause).toBe("missing-parent");
			expect(resolved).not.toBe(UNRESOLVABLE_EQUIVALENT_PATH);
		} finally {
			fs.rmSync(temp, { recursive: true, force: true });
		}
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
