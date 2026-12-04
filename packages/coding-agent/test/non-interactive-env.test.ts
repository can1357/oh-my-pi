import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildNonInteractiveEnv, NON_INTERACTIVE_ENV } from "@oh-my-pi/pi-coding-agent/exec/non-interactive-env";

describe("buildNonInteractiveEnv", () => {
	const utf8 = { LANG: "C.UTF-8", LC_ALL: "C.UTF-8" };
	const legacy = { LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8", PYTHONUTF8: "0" };

	it("pins Windows UTF-8 for a child process without an inherited locale", () => {
		expect(buildNonInteractiveEnv(undefined, { baseEnv: {}, platform: "win32" })).toMatchObject({
			...utf8,
			PYTHONIOENCODING: "utf-8",
			PYTHONUTF8: "1",
		});
	});

	it.each(["linux", "win32"] as const)("pins the agent locale over inherited values on %s", platform => {
		const env = buildNonInteractiveEnv(undefined, { baseEnv: legacy, platform });
		if (platform === "linux" && process.platform === "linux") {
			const shell = Bun.spawnSync(["/bin/sh", "-c", 'printf "%s\\n" "$LC_ALL" "$LC_COLLATE"'], {
				env: { ...legacy, ...env },
				stderr: "pipe",
			});
			expect(shell.exitCode).toBe(0);
			expect(shell.stderr.toString()).toBe("");
			const [all, collation] = shell.stdout.toString().split("\n");
			expect(all || collation).toMatch(/^C(?:\.UTF-8)?$/u);
		} else {
			expect(env).toMatchObject(utf8);
		}
		expect(env.PYTHONIOENCODING).toBeUndefined();
		expect(env.PYTHONUTF8).toBeUndefined();
	});

	// macOS ships no `C.UTF-8`: `initdb` refused to start and `perl` warned on every run (#18540).
	it("pins a locale macOS can load, C in every category but a UTF-8 LC_CTYPE", () => {
		const baseEnv = { LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8", LC_COLLATE: "de_DE.UTF-8", LC_NUMERIC: "de_DE" };
		const env: Record<string, string> = {
			...baseEnv,
			...buildNonInteractiveEnv(undefined, { baseEnv, platform: "darwin" }),
		};
		// POSIX lookup: the first non-empty of LC_ALL, the category, then LANG.
		const effective = (category: string) => [env.LC_ALL, env[category], env.LANG].find(value => value);

		for (const category of ["LC_COLLATE", "LC_MESSAGES", "LC_MONETARY", "LC_NUMERIC", "LC_TIME"]) {
			expect(effective(category)).toBe("C");
		}
		expect(effective("LC_CTYPE")).toBe("en_US.UTF-8");
	});

	it("gives the command's locale and encoding precedence", () => {
		const overrides = { PYTHONUTF8: "0", LC_CTYPE: "en_US.UTF-8" };
		const env = buildNonInteractiveEnv(overrides, { baseEnv: {}, platform: "win32" });
		expect(env).toMatchObject(overrides);
		for (const key of ["PYTHONIOENCODING", "LANG", "LC_ALL"]) expect(env).not.toHaveProperty(key);
	});

	it("preserves an inherited user-shell locale, defaulting only Windows to UTF-8", () => {
		const windows = { baseEnv: {}, platform: "win32", inheritLocale: true } as const;
		expect(buildNonInteractiveEnv(undefined, windows)).toMatchObject(utf8);
		const inherited = buildNonInteractiveEnv(undefined, { ...windows, baseEnv: { LC_CTYPE: "en_US.UTF-8" } });
		const posix = buildNonInteractiveEnv(undefined, { ...windows, platform: "darwin" });
		for (const env of [inherited, posix]) {
			expect(env).not.toHaveProperty("LANG");
			expect(env).not.toHaveProperty("LC_ALL");
		}
	});

	it("does not invent GPG_TTY but honors a command override", () => {
		const options = { baseEnv: {}, platform: "linux" } as const;
		expect(buildNonInteractiveEnv(undefined, options)).not.toHaveProperty("GPG_TTY");
		expect(buildNonInteractiveEnv({ GPG_TTY: "/dev/pts/7" }, options).GPG_TTY).toBe("/dev/pts/7");
	});

	it("uses an executable SSH askpass rejector on POSIX", async () => {
		if (process.platform === "win32") return;
		const proc = Bun.spawn([NON_INTERACTIVE_ENV.SSH_ASKPASS], {
			stdout: "ignore",
			stderr: "ignore",
		});

		expect(await proc.exited).toBe(1);
	});

	it.each([
		["linux", {}, undefined, "true"],
		["win32", {}, undefined, "true"],
		["linux", { PI_BASH_NO_CI: "1" }, undefined, undefined],
		["linux", { CLAUDE_BASH_NO_CI: "1" }, undefined, undefined],
		["win32", { PI_BASH_NO_CI: "1" }, undefined, undefined],
		["linux", { PI_BASH_NO_CI: "1" }, { CI: "0" }, "0"],
	] as const)(
		"sets CI on %s with inherited environment %j and override %j",
		(platform, baseEnv, overrides, expected) => {
			const { CI } = buildNonInteractiveEnv(overrides, { baseEnv, platform });
			if (expected === undefined) expect(CI).toBeUndefined();
			else expect(CI).toBe(expected);
		},
	);
});

it("filters expanded dotenv values while preserving matching and empty launcher values", async () => {
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-env-"));
	try {
		await Bun.write(
			path.join(tmp, ".env"),
			[
				"BASE=loaded-by-omp",
				"EMPTY_PARENT_VAR=project-secret",
				"TEST_ENV_FROM_DOTENV=$BASE-suffix",
				"NODE_ENV=development",
				"export EXPORTED_SECRET=exported",
				"COMMENTED_SECRET=secret # trailing comment",
				"",
			].join("\n"),
		);
		await Bun.write(
			path.join(tmp, ".env.local"),
			"CONVEX_DEPLOYMENT=anonymous:root-local\nCONVEX_URL=http://127.0.0.1:3210\n",
		);
		const procmgrPath = path.resolve(import.meta.dir, "../../utils/src/procmgr.ts");
		const expected = {
			TEST_ENV_FROM_DOTENV: null,
			CONVEX_DEPLOYMENT: null,
			CONVEX_URL: null,
			OMP_TEST_INHERITED_MARKER: "keep-me",
			EMPTY_PARENT_VAR: "",
			NODE_ENV: "development",
			EXPORTED_SECRET: null,
			COMMENTED_SECRET: null,
		};
		const script = `
			import { getShellConfig } from ${JSON.stringify(procmgrPath)};
			const { env } = getShellConfig();
			console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(expected))}.map(key => [key, env[key] ?? null]))));
		`;

		const bunArgSets = process.platform === "linux" ? [[], ["--no-env-file"]] : [["--no-env-file"]];
		for (const bunArgs of bunArgSets) {
			const proc = Bun.spawn([process.execPath, ...bunArgs, "--no-install", "--eval", script], {
				cwd: tmp,
				env: {
					HOME: process.env.HOME ?? "",
					EMPTY_PARENT_VAR: "",
					OMP_TEST_INHERITED_MARKER: "keep-me",
					NODE_ENV: "development",
					PATH: process.env.PATH ?? "",
					SHELL: process.env.SHELL ?? "/bin/bash",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);

			expect(stderr).toBe("");
			expect(exitCode).toBe(0);
			expect(JSON.parse(stdout)).toEqual(expected);
		}
	} finally {
		await fs.rm(tmp, { recursive: true, force: true });
	}
});
