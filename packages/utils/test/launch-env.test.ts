import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	bunEnvFiles,
	deleteEnvName,
	dotenvDefinesKey,
	dotenvFileNames,
	foldEnvName,
	readLaunchEnv,
} from "@oh-my-pi/pi-utils/launch-env";

describe("dotenvFileNames", () => {
	it("lists the project, mode, local and mode-local files, defaulting the mode to development", () => {
		expect(dotenvFileNames("staging")).toEqual([".env", ".env.staging", ".env.local", ".env.staging.local"]);
		expect(dotenvFileNames(undefined)).toEqual([".env", ".env.development", ".env.local", ".env.development.local"]);
	});
});

describe("dotenvDefinesKey", () => {
	let dir: TempDir;
	beforeEach(() => {
		dir = TempDir.createSync("@omp-launch-env-");
	});
	afterEach(async () => {
		await dir.remove();
	});

	it("finds a key in the project dotenv file", async () => {
		await Bun.write(path.join(dir.path(), ".env"), "OTHER=1\nWANTED=2\n");
		expect(dotenvDefinesKey(dir.path(), "WANTED", undefined)).toBe(true);
		expect(dotenvDefinesKey(dir.path(), "MISSING", undefined)).toBe(false);
	});

	it("finds a key written with colon syntax", async () => {
		await Bun.write(path.join(dir.path(), ".env"), "WANTED: 2\n");
		expect(dotenvDefinesKey(dir.path(), "WANTED", undefined)).toBe(true);
	});

	it("checks the default development files when NODE_ENV names another mode", async () => {
		await Bun.write(path.join(dir.path(), ".env.development"), "WANTED=2\n");
		expect(dotenvDefinesKey(dir.path(), "WANTED", "staging")).toBe(true);
	});

	it("finds a key in the file of the named mode", async () => {
		await Bun.write(path.join(dir.path(), ".env.staging.local"), "WANTED=2\n");
		expect(dotenvDefinesKey(dir.path(), "WANTED", "staging")).toBe(true);
		expect(dotenvDefinesKey(dir.path(), "WANTED", "production")).toBe(false);
	});

	it("matches dotenv keys case-insensitively on Windows only", async () => {
		await Bun.write(path.join(dir.path(), ".env"), "wanted=2\n");
		expect(dotenvDefinesKey(dir.path(), "WANTED", undefined, "win32")).toBe(true);
		expect(dotenvDefinesKey(dir.path(), "WANTED", undefined, "linux")).toBe(false);
	});

	it("checks the files --env-file flags name, in every flag form, instead of the autoloaded ones", async () => {
		await Bun.write(path.join(dir.path(), "custom.env"), "WANTED=2\n");
		await Bun.write(path.join(dir.path(), "other.env"), "OTHER=1\n");
		await Bun.write(path.join(dir.path(), ".env"), "AUTOLOADED=1\n");
		const defines = (key: string, execArgv: string[]) =>
			dotenvDefinesKey(dir.path(), key, undefined, "linux", execArgv);
		expect(defines("WANTED", [])).toBe(false);
		expect(defines("WANTED", ["--env-file", "custom.env"])).toBe(true);
		expect(defines("WANTED", [`--env-file=${path.join(dir.path(), "custom.env")}`])).toBe(true);
		// Bun reads a comma-separated list and loads every file in it.
		expect(defines("WANTED", ["--env-file=other.env,custom.env"])).toBe(true);
		// With --env-file Bun skips its autoload, so the cwd's .env does not count.
		expect(defines("AUTOLOADED", ["--env-file=other.env"])).toBe(false);
		expect(defines("AUTOLOADED", [])).toBe(true);
	});

	it("sees a --env-file flag given through BUN_OPTIONS", async () => {
		await Bun.write(path.join(dir.path(), "custom.env"), "WANTED=2\n");
		const script = path.join(dir.path(), "probe.ts");
		const launchEnv = path.resolve(import.meta.dir, "../src/launch-env.ts");
		await Bun.write(
			script,
			`import { dotenvDefinesKey } from ${JSON.stringify(launchEnv)};\nconsole.log(dotenvDefinesKey(process.cwd(), "WANTED", undefined, "darwin"));\n`,
		);
		const result = Bun.spawnSync([process.execPath, script], {
			cwd: dir.path(),
			env: { ...Bun.env, BUN_OPTIONS: "--env-file=custom.env" },
		});
		expect(result.stdout.toString().trim()).toBe("true");
	});
});

describe("readLaunchEnv", () => {
	it("has no launch environment without procfs or a --no-env-file snapshot", () => {
		expect(readLaunchEnv({ procfs: false, snapshot: false, execArgv: ["--no-env-file"] })).toBeUndefined();
	});

	it("keeps the --no-env-file snapshot when a --env-file flag is present too", () => {
		expect(readLaunchEnv({ procfs: false, execArgv: ["--no-env-file", "--env-file=a.env"] })).toBeInstanceOf(Map);
	});

	it("folds snapshot keys on Windows, so a lower-case launcher name is found by its folded name", () => {
		const name = "omp_launch_env_case_test";
		Bun.env[name] = "launcher";
		try {
			const options = { procfs: false, execArgv: ["--no-env-file"] };
			expect(readLaunchEnv({ ...options, platform: "win32" })?.get(name.toUpperCase())).toBe("launcher");
			expect(readLaunchEnv({ ...options, platform: "linux" })?.get(name.toUpperCase())).toBeUndefined();
		} finally {
			delete Bun.env[name];
		}
	});
});

describe("bunEnvFiles", () => {
	it("is undefined without a --env-file flag and lists comma-separated files with one, even an empty one", () => {
		expect(bunEnvFiles(["--no-env-file"])).toBeUndefined();
		expect(bunEnvFiles(["--env-file="])).toEqual([]);
		expect(bunEnvFiles(["--env-file", "a.env,b.env", "--env-file=c.env"])).toEqual(["a.env", "b.env", "c.env"]);
	});

	it("makes an empty --env-file flag skip the autoloaded files, as Bun does", async () => {
		using dir = TempDir.createSync("@omp-launch-env-empty-");
		await Bun.write(path.join(dir.path(), ".env"), "WANTED=1\n");
		expect(dotenvDefinesKey(dir.path(), "WANTED", undefined, "linux", [])).toBe(true);
		expect(dotenvDefinesKey(dir.path(), "WANTED", undefined, "linux", ["--env-file="])).toBe(false);
	});
});

describe("env name folding", () => {
	it("folds to upper case on Windows and leaves names exact elsewhere", () => {
		expect(foldEnvName("omp_Resume", "win32")).toBe("OMP_RESUME");
		expect(foldEnvName("omp_Resume", "linux")).toBe("omp_Resume");
	});

	it("deletes a name case-insensitively on Windows only", () => {
		const win: Record<string, string> = { omp_resume_prefix: "x", OTHER: "y" };
		deleteEnvName(win, "OMP_RESUME_PREFIX", "win32");
		expect(win).toEqual({ OTHER: "y" });
		const posix: Record<string, string> = { omp_resume_prefix: "x", OMP_RESUME_PREFIX: "z" };
		deleteEnvName(posix, "OMP_RESUME_PREFIX", "linux");
		expect(posix).toEqual({ omp_resume_prefix: "x" });
	});
});
