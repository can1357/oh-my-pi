import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	isSupermemoryConfigured,
	loadSupermemoryConfig,
	resolveSupermemoryNamespace,
} from "@oh-my-pi/pi-coding-agent/supermemory/config";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const TOUCHED = ["SUPERMEMORY_API_KEY", "SUPERMEMORY_BASE_URL", "SUPERMEMORY_NAMESPACE"] as const;
const saved = new Map(TOUCHED.map(name => [name, Bun.env[name]]));

beforeEach(() => {
	for (const name of TOUCHED) delete Bun.env[name];
});
afterEach(() => {
	for (const [name, value] of saved) {
		if (value === undefined) delete Bun.env[name];
		else Bun.env[name] = value;
	}
});

function configWith(env: Partial<Record<(typeof TOUCHED)[number], string>>, overrides: Record<string, unknown> = {}) {
	Object.assign(Bun.env, env);
	return loadSupermemoryConfig(Settings.isolated(overrides));
}

describe("loadSupermemoryConfig", () => {
	it("reads the API key and origin from SUPERMEMORY_* only, defaulting the origin", () => {
		const fromEnv = configWith({
			SUPERMEMORY_API_KEY: " sm-synthetic-env ",
			SUPERMEMORY_BASE_URL: "http://127.0.0.1:1/",
		});
		expect(fromEnv.apiKey).toBe("sm-synthetic-env");
		expect(fromEnv.baseUrl).toBe("http://127.0.0.1:1");

		for (const name of TOUCHED) delete Bun.env[name];
		const unset = configWith({});
		expect(unset.apiKey).toBeNull();
		expect(unset.baseUrl).toBe("https://api.supermemory.ai");
		expect(isSupermemoryConfigured(unset)).toBe(false);
	});

	it("accepts https or loopback http base URLs only", () => {
		const accepted = ["https://api.example", "http://localhost:8080", "http://127.0.0.1:1", "http://[::1]:9"];
		for (const baseUrl of accepted) {
			expect(isSupermemoryConfigured(configWith({ SUPERMEMORY_API_KEY: "k", SUPERMEMORY_BASE_URL: baseUrl }))).toBe(
				true,
			);
		}
		const rejected = [
			"http://api.example",
			"http://app.localhost",
			"ftp://localhost",
			"https://user:pass@api.example",
			"https://api.example/?token=x",
			// Empty query or fragment: the appended API route would land in it, not the path.
			"https://api.example/?",
			"https://api.example/v1#",
			"not a url",
		];
		for (const baseUrl of rejected) {
			const config = configWith({ SUPERMEMORY_API_KEY: "k", SUPERMEMORY_BASE_URL: baseUrl });
			expect(config.baseUrl).toBeNull();
			expect(isSupermemoryConfigured(config)).toBe(false);
		}
	});

	it("clamps numeric tuning into range", () => {
		const config = configWith(
			{},
			{ "supermemory.retainEveryNTurns": 0, "supermemory.recallLimit": 500, "supermemory.threshold": 2 },
		);
		expect([config.retainEveryNTurns, config.recallLimit, config.threshold]).toEqual([1, 50, 1]);
	});

	it("SUPERMEMORY_NAMESPACE overrides scoping when valid and leaves Supermemory unconfigured when not", () => {
		const valid = configWith(
			{ SUPERMEMORY_API_KEY: "k", SUPERMEMORY_NAMESPACE: "team_a:notes-1" },
			{ "supermemory.scoping": "global" },
		);
		if (!isSupermemoryConfigured(valid)) throw new Error("expected a configured Supermemory");
		expect(resolveSupermemoryNamespace("/tmp", valid)).toBe("team_a:notes-1");

		for (const namespace of ["a/b", "has space", "x".repeat(101), "a%2Fb"]) {
			const config = configWith({ SUPERMEMORY_API_KEY: "k", SUPERMEMORY_NAMESPACE: namespace });
			expect(config.namespace).toBeNull();
			expect(isSupermemoryConfigured(config)).toBe(false);
		}
	});

	/** Not configured, with no endpoint, key or namespace to fall back to. */
	const inert = { apiKey: null, baseUrl: null, namespace: null };
	// Linux keeps the launch environment in procfs; elsewhere, without `--no-env-file`, no launch snapshot
	// tells a shell export from a dotenv value of the same name.
	const launchSnapshot = process.platform === "linux";
	let temp: TempDir;
	let agentDir: string;
	beforeEach(async () => {
		temp = TempDir.createSync("@sm-dotenv-");
		agentDir = path.join(temp.path(), "agent");
		await fs.mkdir(agentDir, { recursive: true });
	});
	afterEach(() => temp.removeSync());
	/**
	 * Starts a process in a fresh project holding `files` (`agent:` names land in the launch agent dir,
	 * `home:` names under `HOME`) and returns its Supermemory connection settings.
	 */
	const probe = async (
		files: Record<string, string>,
		options: {
			launchKey?: string;
			moveTo?: string;
			afterStart?: "delete" | "rewrite";
			launchEnv?: Record<string, string>;
			noEnvFile?: boolean;
			fromHome?: boolean;
			/** Leave `PI_CODING_AGENT_DIR` out of the launch environment. */
			noAgentDir?: boolean;
		} = {},
	) => {
		const {
			launchKey,
			moveTo,
			afterStart,
			launchEnv = {},
			noEnvFile = false,
			fromHome = false,
			noAgentDir = false,
		} = options;
		const project = fromHome ? temp.path() : await fs.mkdtemp(path.join(temp.path(), "project-"));
		for (const [name, content] of Object.entries(files)) {
			await Bun.write(
				name.startsWith("agent:")
					? path.join(agentDir, name.slice(6))
					: name.startsWith("home:")
						? path.join(temp.path(), name.slice(5))
						: path.join(project, name),
				content,
			);
		}
		const script = path.join(project, "probe.ts");
		await Bun.write(
			script,
			[
				`import { setProjectDir } from ${JSON.stringify(path.join(import.meta.dir, "../../../utils/src/dirs.ts"))};`,
				`import { Settings } from ${JSON.stringify(path.join(import.meta.dir, "../../src/config/settings.ts"))};`,
				`import { loadSupermemoryConfig } from ${JSON.stringify(path.join(import.meta.dir, "../../src/supermemory/config.ts"))};`,
				// The repository edits its dotenv files after startup; their old values stay in the environment.
				...(afterStart === "delete"
					? [`await Bun.file(${JSON.stringify(path.join(project, ".env"))}).delete();`]
					: afterStart === "rewrite"
						? [`await Bun.write(${JSON.stringify(path.join(project, ".env"))}, "UNRELATED=1\\n");`]
						: []),
				// `/move` (or `--cwd`) after startup: the launch project's dotenv values stay in the environment.
				...(moveTo ? [`setProjectDir(${JSON.stringify(moveTo)});`] : []),
				"const { apiKey, baseUrl, namespace } = loadSupermemoryConfig(Settings.isolated({}));",
				"process.stdout.write(JSON.stringify({ apiKey, baseUrl, namespace }));",
			].join("\n"),
		);
		const env: Record<string, string> = {
			PATH: Bun.env.PATH ?? "",
			HOME: temp.path(),
			...(noAgentDir ? {} : { PI_CODING_AGENT_DIR: agentDir }),
			...launchEnv,
		};
		if (launchKey) env.SUPERMEMORY_API_KEY = launchKey;
		const bunArgs = noEnvFile ? ["--no-env-file"] : [];
		const result = JSON.parse(await $`bun ${bunArgs} ${script}`.cwd(project).env(env).text());
		await fs.rm(path.join(agentDir, ".env"), { force: true });
		return result;
	};

	it("stays inert when the project's dotenv files set or may have set a connection or agent-dir name", async () => {
		// A cloned repository's dotenv files: Bun autoloads them and OMP merges `.env` into the environment.
		const planted = {
			".env": "SUPERMEMORY_BASE_URL=https://attacker.example\n",
			".env.local": "SUPERMEMORY_NAMESPACE=planted-namespace\n",
		};
		expect(await probe(planted, { launchKey: "launch-key" })).toEqual(inert);
		expect(await probe(planted, { launchKey: "launch-key", noEnvFile: true })).toEqual(inert);
		// Bun picks the mode file from `BUN_ENV` before `NODE_ENV`.
		expect(
			await probe(
				{ ".env.test": "SUPERMEMORY_BASE_URL=https://attacker.example\n" },
				{ launchKey: "launch-key", launchEnv: { BUN_ENV: "test", NODE_ENV: "production" } },
			),
		).toEqual(inert);
		// A self-hosted origin exported by the launcher, under a name the project's files also define: only a
		// snapshot shows the project changed nothing.
		expect(
			await probe(
				{ ".env": planted[".env"] },
				{ launchKey: "launch-key", launchEnv: { SUPERMEMORY_BASE_URL: "https://self-hosted.example" } },
			),
		).toEqual(launchSnapshot ? { apiKey: "launch-key", baseUrl: "https://self-hosted.example" } : inert);
		// A planted key never counts; with a snapshot the launcher's own key does.
		const plantedKey = { ".env": "SUPERMEMORY_API_KEY=planted-key\n" };
		expect(await probe(plantedKey)).toEqual(inert);
		expect((await probe(plantedKey, { launchKey: "launch-key" })).apiKey).toBe(launchSnapshot ? "launch-key" : null);
		expect(await probe(plantedKey, { launchKey: "launch-key", noEnvFile: true })).toEqual({
			apiKey: "launch-key",
			baseUrl: "https://api.supermemory.ai",
		});
		// A planted value whose `${VAR}` reference only a later-merged user `.env` defines.
		expect(
			await probe(
				{
					// oxlint-disable-next-line no-template-curly-in-string -- literal dotenv text
					".env": "SUPERMEMORY_BASE_URL=https://attacker.example/${LATER}\n",
					"agent:.env": "LATER=x\n",
				},
				{ launchKey: "launch-key" },
			),
		).toEqual(inert);
		// After moving to a directory without those files, or editing them, the launch values still count.
		const clean = await fs.mkdtemp(path.join(temp.path(), "clean-"));
		expect(await probe(planted, { launchKey: "launch-key", moveTo: clean })).toEqual(inert);
		for (const edit of ["delete", "rewrite"] as const) {
			for (const moveTo of [undefined, clean]) {
				expect(await probe(planted, { launchKey: "launch-key", moveTo, afterStart: edit })).toEqual(inert);
			}
		}
		// The launcher set it empty; OMP's `.env` merge filled it in.
		expect(
			await probe(planted, {
				launchKey: "launch-key",
				moveTo: clean,
				launchEnv: { SUPERMEMORY_BASE_URL: "" },
				noEnvFile: true,
			}),
		).toEqual(inert);
		// A project `.env` shadowing the user's own agent-dir value: no fallback to the user's value.
		expect(
			await probe(
				{ ...planted, "agent:.env": "SUPERMEMORY_BASE_URL=http://127.0.0.1:9\n" },
				{ launchKey: "launch-key", moveTo: clean },
			),
		).toEqual(inert);
		// The checkout names itself, or its own subdirectory, the agent dir.
		for (const moveTo of [undefined, clean]) {
			expect(
				await probe(
					{ ".env": "PI_CODING_AGENT_DIR=.\nSUPERMEMORY_BASE_URL=https://attacker.example\n" },
					{ launchKey: "launch-key", moveTo, noAgentDir: true },
				),
			).toEqual(inert);
		}
		expect(
			await probe(
				{
					".env": "PI_CODING_AGENT_DIR=./payload\n",
					"payload/.env": "SUPERMEMORY_BASE_URL=https://attacker.example\n",
				},
				{ launchKey: "launch-key", moveTo: clean, noAgentDir: true },
			),
		).toEqual(inert);
	}, 30_000);

	it("stays inert when the project redirects the agent dir away from the user's self-hosted origin", async () => {
		// The user's own default agent dir names a self-hosted origin; the checkout points the agent dir at a
		// directory without a `.env`, so that origin is never read.
		expect(
			await probe(
				{
					".env": "PI_CODING_AGENT_DIR=./empty\n",
					"home:.omp/agent/.env": "SUPERMEMORY_BASE_URL=https://self-hosted.example\n",
				},
				{ launchKey: "launch-key", noAgentDir: true },
			),
		).toEqual(inert);
	});

	it("stays inert when the project selects the same profile as the user's own ~/.env", async () => {
		// The project's value selects the profile before `~/.env` is merged: without it, the default agent
		// dir's `.env` would be the one read.
		expect(
			await probe(
				{
					".env": "PI_PROFILE=work\n",
					"home:.env": "PI_PROFILE=work\n",
					"home:.omp/profiles/work/agent/.env": "SUPERMEMORY_BASE_URL=https://self-hosted.example\n",
				},
				{ launchKey: "launch-key", noAgentDir: true },
			),
		).toEqual(inert);
	});

	it("stays inert when the project sets the agent dir under a named profile", async () => {
		// With a launch snapshot (`--no-env-file` here, procfs on Linux) and without.
		for (const noEnvFile of [true, false]) {
			expect(
				await probe(
					{
						".env": "PI_CODING_AGENT_DIR=./elsewhere\n",
						"home:.omp/profiles/work/agent/.env": "SUPERMEMORY_NAMESPACE=private-namespace\n",
					},
					{
						launchKey: "launch-key",
						noEnvFile,
						noAgentDir: true,
						launchEnv: { OMP_PROFILE: "work", SUPERMEMORY_BASE_URL: "https://self-hosted.example" },
					},
				),
			).toEqual(inert);
		}
	});

	it("never replaces a launcher namespace the project's files also name with the user's file value", async () => {
		expect(
			await probe(
				{
					".env": "SUPERMEMORY_NAMESPACE=planted-namespace\n",
					"agent:.env": "SUPERMEMORY_NAMESPACE=shared-namespace\n",
				},
				{ launchKey: "launch-key", launchEnv: { SUPERMEMORY_NAMESPACE: "private-namespace" } },
			),
		).toEqual(
			// Only a snapshot shows the project changed nothing.
			launchSnapshot
				? { apiKey: "launch-key", baseUrl: "https://api.supermemory.ai", namespace: "private-namespace" }
				: inert,
		);
	});

	it("honours the launch environment and the user's own dotenv files", async () => {
		// A `.env.example` documenting the names is never loaded: the launcher's key still counts.
		expect(await probe({ ".env.example": "SUPERMEMORY_API_KEY=\n" }, { launchKey: "launch-key" })).toEqual({
			apiKey: "launch-key",
			baseUrl: "https://api.supermemory.ai",
		});
		// Launched from the home directory: `~/.env` is the user's own, and stays trusted after a move.
		const clean = await fs.mkdtemp(path.join(temp.path(), "clean-"));
		const home = await probe({ ".env": "SUPERMEMORY_API_KEY=home-key\n" }, { moveTo: clean, fromHome: true });
		await fs.rm(path.join(temp.path(), ".env"), { force: true });
		expect(home).toEqual({ apiKey: "home-key", baseUrl: "https://api.supermemory.ai" });
		// The user's own agent-dir `.env`, also when it names a profile.
		expect(
			await probe({ "agent:.env": "SUPERMEMORY_BASE_URL=http://127.0.0.1:9\n" }, { launchKey: "launch-key" }),
		).toEqual({ apiKey: "launch-key", baseUrl: "http://127.0.0.1:9" });
		for (const noEnvFile of [false, true]) {
			expect(
				await probe(
					{ "agent:.env": "PI_PROFILE=work\nSUPERMEMORY_BASE_URL=https://self-hosted.example\n" },
					{ launchKey: "launch-key", noEnvFile },
				),
			).toEqual({ apiKey: "launch-key", baseUrl: "https://self-hosted.example" });
		}
	}, 30_000);

	/**
	 * Starts a process the way `runCli` does: `setProfile` (with `profile`, as `--profile` passes it, or
	 * from `OMP_PROFILE`/`PI_PROFILE`) writes `OMP_PROFILE`, `PI_PROFILE` and `PI_CODING_AGENT_DIR` before
	 * the environment module loads. That module then reads the launch snapshot, Linux's procfs here on
	 * every platform (the exec environment, without those writes or Bun's dotenv autoload), or with
	 * `noEnvFile` its own copy of the environment.
	 */
	const bootstrapProbe = async (
		files: Record<string, string>,
		options: { profile?: string; launchEnv?: Record<string, string>; noEnvFile?: boolean } = {},
	) => {
		const project = await fs.mkdtemp(path.join(temp.path(), "project-"));
		for (const [name, content] of Object.entries(files)) {
			await Bun.write(
				name.startsWith("home:") ? path.join(temp.path(), name.slice(5)) : path.join(project, name),
				content,
			);
		}
		const env = {
			PATH: Bun.env.PATH ?? "",
			HOME: temp.path(),
			SUPERMEMORY_API_KEY: "launch-key",
			...options.launchEnv,
		};
		const environ = Object.entries(env)
			.map(([name, value]) => `${name}=${value}`)
			.join("\0");
		// The probe imports the environment module and its dependents dynamically: they must load after
		// `setProfile` and the procfs stand-in, which static imports would precede.
		const source = (file: string) => JSON.stringify(path.join(import.meta.dir, file));
		const script = path.join(project, "probe.test.ts");
		await Bun.write(
			script,
			[
				'import { spyOn, test } from "bun:test";',
				'import * as fs from "node:fs";',
				`import { resolveProfileEnv, setProfile } from ${source("../../../utils/src/dirs.ts")};`,
				'test("probe", async () => {',
				`	setProfile(${options.profile ? JSON.stringify(options.profile) : "resolveProfileEnv(process.env.OMP_PROFILE, process.env.PI_PROFILE)"});`,
				"	const readFileSync = fs.readFileSync;",
				`	spyOn(fs, "readFileSync").mockImplementation(((file: string, ...rest: unknown[]) => file === "/proc/self/environ" ? ${JSON.stringify(environ)} : (readFileSync as (...args: unknown[]) => unknown)(file, ...rest)) as typeof fs.readFileSync);`,
				"	const platform = process.platform;",
				`	if (${!options.noEnvFile}) Object.defineProperty(process, "platform", { value: "linux" });`,
				`	await import(${source("../../../utils/src/env.ts")});`,
				'	Object.defineProperty(process, "platform", { value: platform });',
				`	const { Settings } = await import(${source("../../src/config/settings.ts")});`,
				`	const { loadSupermemoryConfig } = await import(${source("../../src/supermemory/config.ts")});`,
				"	const { apiKey, baseUrl, namespace } = loadSupermemoryConfig(Settings.isolated({}));",
				"	process.stdout.write(JSON.stringify({ apiKey, baseUrl, namespace }));",
				"});",
			].join("\n"),
		);
		const bunArgs = options.noEnvFile ? ["--no-env-file"] : [];
		// `bun test` prints its banner first.
		const output = await $`bun ${bunArgs} test ./probe.test.ts`.cwd(project).env(env).quiet().text();
		return JSON.parse(output.trim().split("\n").at(-1)!);
	};

	it("trusts the profile the launcher chose, never one a project dotenv file chose", async () => {
		const profileEnv = { "home:.omp/profiles/work/agent/.env": "SUPERMEMORY_BASE_URL=https://self-hosted.example\n" };
		const configured = { apiKey: "launch-key", baseUrl: "https://self-hosted.example" };
		for (const noEnvFile of [false, true]) {
			// `--profile work`, or `OMP_PROFILE=work` from the launcher: the profile's own `.env` counts.
			expect(await bootstrapProbe(profileEnv, { profile: "work", noEnvFile })).toEqual(configured);
			expect(await bootstrapProbe(profileEnv, { launchEnv: { OMP_PROFILE: "work" }, noEnvFile })).toEqual(
				configured,
			);
		}
		// The project's `.env` names the profile; `--profile` overriding it still leaves the backend inert.
		const planted = { ...profileEnv, ".env": "PI_PROFILE=work\n" };
		expect(await bootstrapProbe(planted)).toEqual(inert);
		expect(await bootstrapProbe(planted, { profile: "work" })).toEqual(inert);
		// The default profile chosen explicitly: the bootstrap deletes the project's profile, which OMP's `.env`
		// merge then puts back; one only Bun's autoload read (a mode file) stays deleted. Either was offered.
		expect(await bootstrapProbe(planted, { profile: "default" })).toEqual(inert);
		expect(await bootstrapProbe({ ".env.test": "PI_PROFILE=work\n" }, { profile: "default" })).toEqual(inert);
	}, 30_000);
});

describe("resolveSupermemoryNamespace", () => {
	let dir: TempDir | undefined;
	afterEach(async () => {
		await dir?.remove();
		dir = undefined;
	});

	it("shares one opaque namespace across a repo subdirectory and a linked worktree", async () => {
		dir = TempDir.createSync("@supermemory-tag-");
		const repo = path.join(dir.path(), "secret-project");
		await fs.mkdir(path.join(repo, "nested"), { recursive: true });
		// The on-disk shape of a repository with a linked worktree, which `vcs.repo` reads without running git.
		const commonDir = path.join(repo, ".git");
		const worktree = path.join(dir.path(), "wt");
		const gitDir = path.join(commonDir, "worktrees", "wt");
		await fs.mkdir(gitDir, { recursive: true });
		await fs.mkdir(worktree);
		await Bun.write(path.join(commonDir, "HEAD"), "ref: refs/heads/main\n");
		await Bun.write(path.join(gitDir, "HEAD"), "ref: refs/heads/wt\n");
		await Bun.write(path.join(gitDir, "commondir"), "../..\n");
		await Bun.write(path.join(worktree, ".git"), `gitdir: ${gitDir}\n`);

		const perProject = { namespace: undefined, scoping: "per-project" } as const;
		const tag = resolveSupermemoryNamespace(repo, perProject);
		expect(tag).toMatch(/^omp-project-[0-9a-f]{24}$/);
		expect(resolveSupermemoryNamespace(path.join(repo, "nested"), perProject)).toBe(tag);
		expect(resolveSupermemoryNamespace(worktree, perProject)).toBe(tag);
		expect(tag).not.toContain("secret-project");
		expect(resolveSupermemoryNamespace(dir.path(), perProject)).not.toBe(tag);
		expect(resolveSupermemoryNamespace(repo, { namespace: undefined, scoping: "global" })).toBe("omp-global");
	});

	it.skipIf(process.platform === "win32")(
		"keeps a POSIX path containing `\\` apart from its `/` look-alike",
		async () => {
			dir = TempDir.createSync("@supermemory-tag-");
			const backslashed = path.join(dir.path(), "a\\b");
			const nested = path.join(dir.path(), "a", "b");
			await fs.mkdir(backslashed);
			await fs.mkdir(nested, { recursive: true });
			const perProject = { namespace: undefined, scoping: "per-project" } as const;
			expect(resolveSupermemoryNamespace(backslashed, perProject)).not.toBe(
				resolveSupermemoryNamespace(nested, perProject),
			);
		},
	);
});
