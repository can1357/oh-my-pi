import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash, releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { clearDirenvCachesForTests } from "@oh-my-pi/pi-coding-agent/exec/direnv";
import {
	type BashEnvPolicy,
	CORE_SHELL_ENV_VARS,
	DEFAULT_SECRET_ENV_EXCLUDES,
	filterEnvAdditions,
	filterShellEnv,
	isActiveBashEnvPolicy,
	validateBashEnvPolicy,
	WINDOWS_CORE_SHELL_ENV_VARS,
} from "@oh-my-pi/pi-coding-agent/exec/env-policy";
import { cfgBashEnvPolicy } from "@oh-my-pi/pi-coding-agent/exec/settings";
import { getOrCreateSnapshot } from "@oh-my-pi/pi-coding-agent/utils/shell-snapshot";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { __resetShellConfigCacheForTests } from "@oh-my-pi/pi-utils/procmgr";

describe("bash.envPolicy unit contract", () => {
	const sampleEnv: Readonly<Record<string, string>> = {
		HOME: "/home/tester",
		PATH: "/usr/local/bin:/usr/bin:/bin",
		LANG: "en_US.UTF-8",
		TERM: "xterm-256color",
		DIRENV_CONFIG: "/home/tester/.config/direnv-custom",
		NODE_ENV: "development",
		CUSTOM_APP_FLAG: "enabled",
		OPENAI_API_KEY: "sk-live-openai",
		github_token: "ghp_live_token",
		MY_SECRET_VAL: "s3cr3t",
		AWS_REGION: "us-east-1",
		APP_1: "one",
		APP_12: "twelve",
	};

	it("treats undefined, the default {} and explicit opt-out policies as inactive and leaves env unchanged without mutation", () => {
		expect(isActiveBashEnvPolicy(undefined)).toBe(false);
		expect(isActiveBashEnvPolicy({})).toBe(false);
		expect(isActiveBashEnvPolicy({ ignoreDefaultExcludes: true })).toBe(false);
		expect(isActiveBashEnvPolicy({ exclude: [], include: [], set: {} })).toBe(false);
		expect(
			isActiveBashEnvPolicy({
				inherit: "all",
				ignoreDefaultExcludes: true,
				exclude: [],
				include: [],
				set: {},
			}),
		).toBe(false);

		const inputCopy = { ...sampleEnv };
		const fromUndefined = filterShellEnv(inputCopy, undefined);
		const fromDefault = filterShellEnv(inputCopy, {});
		const fromOptOut = filterShellEnv(inputCopy, { ignoreDefaultExcludes: true });

		expect(fromUndefined).toEqual(sampleEnv);
		expect(fromDefault).toEqual(sampleEnv);
		expect(fromOptOut).toEqual(sampleEnv);
		expect(fromUndefined).not.toBe(inputCopy);
		expect(fromDefault).not.toBe(inputCopy);
		expect(fromOptOut).not.toBe(inputCopy);

		fromOptOut.MUTATED = "yes";
		expect(inputCopy.MUTATED).toBeUndefined();
	});

	it("scrubs default secret patterns case-insensitively once any field is configured unless ignoreDefaultExcludes is true", () => {
		expect(DEFAULT_SECRET_ENV_EXCLUDES).toEqual(["*KEY*", "*SECRET*", "*TOKEN*"]);
		expect(isActiveBashEnvPolicy({ inherit: "all" })).toBe(true);
		expect(isActiveBashEnvPolicy({ ignoreDefaultExcludes: false })).toBe(true);
		expect(isActiveBashEnvPolicy({ exclude: ["NODE_ENV"] })).toBe(true);
		expect(isActiveBashEnvPolicy({ set: { EXTRA: "1" } })).toBe(true);

		const scrubbed = filterShellEnv(sampleEnv, { inherit: "all" });
		expect(scrubbed.OPENAI_API_KEY).toBeUndefined();
		expect(scrubbed.github_token).toBeUndefined();
		expect(scrubbed.MY_SECRET_VAL).toBeUndefined();
		expect(scrubbed.PATH).toBe(sampleEnv.PATH);
		expect(scrubbed.HOME).toBe(sampleEnv.HOME);
		expect(scrubbed.NODE_ENV).toBe("development");
		expect(scrubbed.CUSTOM_APP_FLAG).toBe("enabled");
		expect(filterShellEnv(sampleEnv, { ignoreDefaultExcludes: false })).toEqual(scrubbed);
		expect(filterShellEnv(sampleEnv, { set: { EXTRA: "1" } })).toEqual({ ...scrubbed, EXTRA: "1" });

		// Custom excludes keep the default patterns unless the policy opts out of them.
		const { NODE_ENV: _nodeEnv, ...withoutNodeEnv } = scrubbed;
		expect(filterShellEnv(sampleEnv, { exclude: ["NODE_ENV"] })).toEqual(withoutNodeEnv);
		const customOnly = filterShellEnv(sampleEnv, { exclude: ["NODE_ENV"], ignoreDefaultExcludes: true });
		expect(customOnly.OPENAI_API_KEY).toBe("sk-live-openai");
		expect(customOnly.NODE_ENV).toBeUndefined();
	});

	it("keeps only core vars under inherit: 'core' and drops all inherited vars under inherit: 'none'", () => {
		expect(isActiveBashEnvPolicy({ inherit: "core" })).toBe(true);
		expect(isActiveBashEnvPolicy({ inherit: "none" })).toBe(true);
		expect(CORE_SHELL_ENV_VARS.has("PATH")).toBe(true);
		expect(CORE_SHELL_ENV_VARS.has("HOME")).toBe(true);
		expect(CORE_SHELL_ENV_VARS.has("DIRENV_CONFIG")).toBe(true);

		// DIRENV_CONFIG is a path like HOME and XDG_*: dropping it would disable direnv auto-loading.
		const coreFiltered = filterShellEnv(sampleEnv, { inherit: "core" }, { platform: "linux" });
		expect(coreFiltered).toEqual({
			HOME: "/home/tester",
			PATH: "/usr/local/bin:/usr/bin:/bin",
			LANG: "en_US.UTF-8",
			TERM: "xterm-256color",
			DIRENV_CONFIG: "/home/tester/.config/direnv-custom",
		});

		const noneFiltered = filterShellEnv(sampleEnv, {
			inherit: "none",
			set: { ONLY_EXPLICIT: "1" },
		});
		expect(noneFiltered).toEqual({ ONLY_EXPLICIT: "1" });
	});

	it("preserves Windows core environment variables case-insensitively under inherit: 'core'", () => {
		expect(WINDOWS_CORE_SHELL_ENV_VARS.has("USERPROFILE")).toBe(true);
		expect(WINDOWS_CORE_SHELL_ENV_VARS.has("SYSTEMROOT")).toBe(true);
		expect(WINDOWS_CORE_SHELL_ENV_VARS.has("COMSPEC")).toBe(true);
		expect(WINDOWS_CORE_SHELL_ENV_VARS.has("PROGRAMFILES(X86)")).toBe(true);

		const windowsEnv: Readonly<Record<string, string>> = {
			Path: "C:\\Windows\\System32;C:\\Program Files\\Git\\usr\\bin",
			UserProfile: "C:\\Users\\tester",
			LocalAppData: "C:\\Users\\tester\\AppData\\Local",
			AppData: "C:\\Users\\tester\\AppData\\Roaming",
			Temp: "C:\\Users\\tester\\AppData\\Local\\Temp",
			tmp: "C:\\Users\\tester\\AppData\\Local\\Temp",
			SystemRoot: "C:\\Windows",
			SystemDrive: "C:",
			ComSpec: "C:\\Windows\\System32\\cmd.exe",
			WinDir: "C:\\Windows",
			PATHEXT: ".COM;.EXE;.BAT;.CMD",
			ProgramFiles: "C:\\Program Files",
			"ProgramFiles(x86)": "C:\\Program Files (x86)",
			ProgramData: "C:\\ProgramData",
			HomeDrive: "C:",
			HomePath: "\\Users\\tester",
			USERNAME: "tester",
			OS: "Windows_NT",
			NUMBER_OF_PROCESSORS: "8",
			PROCESSOR_ARCHITECTURE: "AMD64",
			ALLUSERSPROFILE: "C:\\ProgramData",
			PUBLIC: "C:\\Users\\Public",
			MSYSTEM: "MINGW64",
			OPENAI_API_KEY: "sk-win-secret",
			CUSTOM_APP_FLAG: "drop-me",
		};

		const filtered = filterShellEnv(windowsEnv, { inherit: "core" }, { platform: "win32" });
		expect(filtered).toEqual({
			Path: windowsEnv.Path,
			UserProfile: windowsEnv.UserProfile,
			LocalAppData: windowsEnv.LocalAppData,
			AppData: windowsEnv.AppData,
			Temp: windowsEnv.Temp,
			tmp: windowsEnv.tmp,
			SystemRoot: windowsEnv.SystemRoot,
			SystemDrive: windowsEnv.SystemDrive,
			ComSpec: windowsEnv.ComSpec,
			WinDir: windowsEnv.WinDir,
			PATHEXT: windowsEnv.PATHEXT,
			ProgramFiles: windowsEnv.ProgramFiles,
			"ProgramFiles(x86)": windowsEnv["ProgramFiles(x86)"],
			ProgramData: windowsEnv.ProgramData,
			HomeDrive: windowsEnv.HomeDrive,
			HomePath: windowsEnv.HomePath,
			USERNAME: windowsEnv.USERNAME,
			OS: windowsEnv.OS,
			NUMBER_OF_PROCESSORS: windowsEnv.NUMBER_OF_PROCESSORS,
			PROCESSOR_ARCHITECTURE: windowsEnv.PROCESSOR_ARCHITECTURE,
			ALLUSERSPROFILE: windowsEnv.ALLUSERSPROFILE,
			PUBLIC: windowsEnv.PUBLIC,
			MSYSTEM: windowsEnv.MSYSTEM,
		});
		expect(filtered.OPENAI_API_KEY).toBeUndefined();
		expect(filtered.CUSTOM_APP_FLAG).toBeUndefined();
	});

	it("enforces exclude, include, and set precedence with case-insensitive * and ? globs", () => {
		const filtered = filterShellEnv(sampleEnv, {
			exclude: ["aws_*", "app_?"],
			include: ["path", "app_*", "node_*", "openai_*"],
			set: {
				OPENAI_API_KEY: "explicit-override",
				INJECTED_VAR: "hello",
			},
		});

		expect(filtered).toEqual({
			PATH: sampleEnv.PATH,
			NODE_ENV: "development",
			APP_12: "twelve",
			OPENAI_API_KEY: "explicit-override",
			INJECTED_VAR: "hello",
		});
	});

	it("drops excluded project additions consistently with host exclude precedence", () => {
		const additions: Readonly<Record<string, string>> = {
			OPENAI_API_KEY: "sk-envrc",
			VIRTUAL_ENV: "/repo/.venv",
			DATABASE_URL: "postgres://db",
		};
		expect(filterEnvAdditions(additions, undefined)).toBe(additions);
		expect(filterEnvAdditions(additions, {})).toBe(additions);
		expect(filterEnvAdditions(additions, { inherit: "none" })).toEqual({
			VIRTUAL_ENV: "/repo/.venv",
			DATABASE_URL: "postgres://db",
		});
		// Exclude wins over include just as in filterShellEnv; only ignoreDefaultExcludes lifts defaults.
		expect(
			filterEnvAdditions(additions, { inherit: "core", exclude: ["database_*"], include: ["openai_api_key"] }),
		).toEqual({ VIRTUAL_ENV: "/repo/.venv" });
		expect(
			filterEnvAdditions(additions, {
				inherit: "all",
				ignoreDefaultExcludes: true,
				exclude: ["database_*"],
			}),
		).toEqual({ OPENAI_API_KEY: "sk-envrc", VIRTUAL_ENV: "/repo/.venv" });
	});

	it("validates and normalizes policy configs while rejecting malformed fields", () => {
		expect(validateBashEnvPolicy(undefined)).toEqual({});

		const exclude = ["*FOO*"];
		const include = ["PATH"];
		const set = { CUSTOM: "value" };
		const normalized = validateBashEnvPolicy({
			inherit: "core",
			ignoreDefaultExcludes: false,
			exclude,
			include,
			set,
		});
		expect(normalized).toEqual({
			inherit: "core",
			ignoreDefaultExcludes: false,
			exclude: ["*FOO*"],
			include: ["PATH"],
			set: { CUSTOM: "value" },
		});
		// Normalized arrays and set map must not alias mutable caller inputs.
		exclude.push("EXTRA");
		include.push("HOME");
		set.CUSTOM = "mutated";
		expect(normalized.exclude).toEqual(["*FOO*"]);
		expect(normalized.include).toEqual(["PATH"]);
		expect(normalized.set).toEqual({ CUSTOM: "value" });

		const invalidInputs: unknown[] = [
			null,
			"core",
			42,
			["PATH"],
			{ inherit: "partial" },
			{ inherit: 123 },
			{ ignoreDefaultExcludes: "false" },
			{ exclude: "*KEY*" },
			{ exclude: ["*KEY*", 123] },
			{ include: [null] },
			{ set: null },
			{ set: [] },
			{ set: { FOO: 42 } },
			{ set: { "": "empty-key" } },
			{ unknownOption: true },
		];
		for (const bad of invalidInputs) {
			expect(() => validateBashEnvPolicy(bad)).toThrow();
		}
	});
});

describe("bash.envPolicy end-to-end execution", () => {
	const testEnvKeys = [
		"OMP_ENV_POLICY_TEST_KEY",
		"omp_env_policy_test_token",
		"OMP_ENV_POLICY_TEST_SECRET_VAL",
		"OMP_ENV_POLICY_TEST_KEEP",
		"BUILD-TOKEN",
	] as const;

	let tempDir: string;
	let sessionId: string;
	let savedEnv: Record<string, string | undefined>;

	beforeEach(async () => {
		tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-env-policy-")));
		sessionId = `env-policy-test-${crypto.randomUUID()}`;
		savedEnv = {};
		for (const key of testEnvKeys) {
			savedEnv[key] = process.env[key];
		}
		process.env.OMP_ENV_POLICY_TEST_KEY = "sk-test-secret-key";
		process.env.omp_env_policy_test_token = "tok-test-lowercase";
		process.env.OMP_ENV_POLICY_TEST_SECRET_VAL = "hidden-secret";
		process.env.OMP_ENV_POLICY_TEST_KEEP = "keep-me";
		process.env["BUILD-TOKEN"] = "hyphen-secret-token";
		__resetShellConfigCacheForTests();
		clearDirenvCachesForTests();
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir });
	});

	afterEach(() => {
		releaseShellSessions(sessionId);
		for (const key of testEnvKeys) {
			const previous = savedEnv[key];
			if (previous === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = previous;
			}
		}
		__resetShellConfigCacheForTests();
		clearDirenvCachesForTests();
		resetSettingsForTest();
		removeSyncWithRetries(tempDir);
	});

	it("registers bash.envPolicy with an inactive empty default and rejects invalid overrides", () => {
		expect(cfgBashEnvPolicy.get(Settings.instance)).toEqual({});
		expect(isActiveBashEnvPolicy(cfgBashEnvPolicy.get(Settings.instance))).toBe(false);
		expect(() =>
			cfgBashEnvPolicy.override(Settings.instance, { inherit: "bogus" } as unknown as BashEnvPolicy),
		).toThrow();
	});

	it("passes ambient secrets through by default and scrubs them in executeBash once configured, keeping explicit env, non-identifier names, user-shell bypass, and opt-out", async () => {
		const probe = `printf "%s|%s|%s|%s" "\${OMP_ENV_POLICY_TEST_KEY:-UNSET}" "\${omp_env_policy_test_token:-UNSET}" "\${OMP_ENV_POLICY_TEST_SECRET_VAL:-UNSET}" "\${OMP_ENV_POLICY_TEST_KEEP:-UNSET}"`;

		// The default `{}` is opt-in: agent commands keep the host environment.
		const untouched = await executeBash(probe, { cwd: tempDir, timeout: 5000, sessionKey: sessionId });
		expect(untouched.exitCode).toBe(0);
		expect(untouched.output.trim()).toBe("sk-test-secret-key|tok-test-lowercase|hidden-secret|keep-me");

		// Configuring any field scrubs `*KEY*`, `*SECRET*`, and `*TOKEN*`.
		cfgBashEnvPolicy.override(Settings.instance, { inherit: "all" });
		const scrubbed = await executeBash(probe, { cwd: tempDir, timeout: 5000, sessionKey: sessionId });
		expect(scrubbed.exitCode).toBe(0);
		expect(scrubbed.output.trim()).toBe("UNSET|UNSET|UNSET|keep-me");

		// Scrubbing also applies to spawned external child processes and non-identifier names.
		const childCheck = await executeBash(
			"printenv OMP_ENV_POLICY_TEST_KEY || echo MISSING_KEY; printenv BUILD-TOKEN || echo MISSING_HYPHEN",
			{ cwd: tempDir, timeout: 5000, sessionKey: sessionId },
		);
		expect(childCheck.exitCode).toBe(0);
		expect(childCheck.output.trim().split("\n")).toEqual(["MISSING_KEY", "MISSING_HYPHEN"]);

		// Explicit per-call options.env overrides remain visible.
		const withCallerEnv = await executeBash(probe, {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: sessionId,
			env: { OMP_ENV_POLICY_TEST_KEY: "caller-supplied" },
		});
		expect(withCallerEnv.exitCode).toBe(0);
		expect(withCallerEnv.output.trim()).toBe("caller-supplied|UNSET|UNSET|keep-me");

		// User-shell `!` commands bypass bash.envPolicy so interactive commands retain host env.
		const userShell = await executeBash(probe, {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: sessionId,
			useUserShell: true,
		});
		expect(userShell.exitCode).toBe(0);
		expect(userShell.output.trim()).toBe("sk-test-secret-key|tok-test-lowercase|hidden-secret|keep-me");

		// `ignoreDefaultExcludes: true` leaves a configured `inherit: "all"` nothing to scrub.
		cfgBashEnvPolicy.override(Settings.instance, { inherit: "all", ignoreDefaultExcludes: true });
		const optedOut = await executeBash(probe, { cwd: tempDir, timeout: 5000, sessionKey: sessionId });
		expect(optedOut.exitCode).toBe(0);
		expect(optedOut.output.trim()).toBe("sk-test-secret-key|tok-test-lowercase|hidden-secret|keep-me");
	});

	it("preserves persistent shell identity across per-command env overrides and keeps shell-exported vars under an active policy", async () => {
		cfgBashEnvPolicy.override(Settings.instance, { inherit: "all" });
		const first = await executeBash("export PERSISTED_STATE=from-call-1; export OMP_ENV_POLICY_TEST_KEY=from-shell", {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: sessionId,
		});
		expect(first.exitCode).toBe(0);

		// A per-command env override must reuse the same persistent shell,
		// and a shell-exported variable whose name matches `*KEY*` must survive.
		const second = await executeBash(
			`printf "%s|%s|%s" "\${PERSISTED_STATE:-UNSET}" "\${OMP_ENV_POLICY_TEST_KEY:-UNSET}" "\${PER_CALL_ONLY:-UNSET}"`,
			{
				cwd: tempDir,
				timeout: 5000,
				sessionKey: sessionId,
				env: { PER_CALL_ONLY: "one-shot" },
			},
		);
		expect(second.exitCode).toBe(0);
		expect(second.output.trim()).toBe("from-call-1|from-shell|one-shot");

		// Subsequent command without options.env stays on the same persistent shell and drops PER_CALL_ONLY.
		const third = await executeBash(
			`printf "%s|%s|%s" "\${PERSISTED_STATE:-UNSET}" "\${OMP_ENV_POLICY_TEST_KEY:-UNSET}" "\${PER_CALL_ONLY:-UNSET}"`,
			{ cwd: tempDir, timeout: 5000, sessionKey: sessionId },
		);
		expect(third.exitCode).toBe(0);
		expect(third.output.trim()).toBe("from-call-1|from-shell|UNSET");
	});

	it("preserves OMP launcher session markers under inherit: 'core' while applying policy set overrides", async () => {
		cfgBashEnvPolicy.override(Settings.instance, {
			inherit: "core",
			set: { OMP_ENV_POLICY_SET_VAR: "injected-by-policy" },
		});

		const result = await executeBash(
			`printf "%s|%s|%s|%s|%s|%s" "\${PATH:+HAS_PATH}" "\${OMPCODE:-UNSET}" "\${CLAUDECODE:-UNSET}" "\${OMP_ENV_POLICY_TEST_KEEP:-UNSET}" "\${OMP_ENV_POLICY_TEST_KEY:-UNSET}" "\${OMP_ENV_POLICY_SET_VAR:-UNSET}"`,
			{ cwd: tempDir, timeout: 5000, sessionKey: sessionId },
		);
		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("HAS_PATH|1|1|UNSET|UNSET|injected-by-policy");
	});

	it("keeps RunTrace command text and offsets aligned with finalCommand under an active policy without injected unset prefixes", async () => {
		cfgBashEnvPolicy.override(Settings.instance, { inherit: "all" });
		const cmd = "echo trace-offset-ok";
		const result = await executeBash(cmd, {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: sessionId,
			onTrace: () => {},
		});
		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("trace-offset-ok");
		expect(result.trace?.script).toBe(cmd);
		expect(result.trace?.units[0]?.at).toBe(0);
		expect(result.trace?.units[0]?.bytes).toBe(Buffer.byteLength(cmd));
		const expandedCommands = (result.trace?.history ?? [])
			.filter(event => event.kind === "CmdExpanded")
			.map(event => event.argv);
		expect(expandedCommands).toContainEqual(["echo", "trace-offset-ok"]);
		expect(expandedCommands.some(argv => argv?.[0] === "unset")).toBe(false);
	});

	it("applies envPolicy before direnv evaluates .envrc, drops excluded .envrc exports, and isolates direnv caches from user-shell commands", async () => {
		const xdgKeys = ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "DIRENV_CONFIG"] as const;
		const savedXdg: Record<string, string | undefined> = {};
		for (const key of xdgKeys) {
			savedXdg[key] = Bun.env[key];
		}

		try {
			const xdgRoot = path.join(tempDir, "xdg");
			const projectDir = path.join(tempDir, "project");
			fs.mkdirSync(projectDir, { recursive: true });
			Bun.env.HOME = path.join(xdgRoot, "home");
			Bun.env.XDG_DATA_HOME = path.join(xdgRoot, "data");
			Bun.env.XDG_CONFIG_HOME = path.join(xdgRoot, "config");
			Bun.env.XDG_CACHE_HOME = path.join(xdgRoot, "cache");
			delete Bun.env.DIRENV_CONFIG;
			__resetShellConfigCacheForTests();
			clearDirenvCachesForTests();

			const envrcPath = path.join(projectDir, ".envrc");
			const envrcBody = [
				`export DIRENV_SEEN_SCRUBBED="\${OMP_ENV_POLICY_TEST_KEY:-UNSET}"`,
				`export DIRENV_SEEN_KEEP="\${OMP_ENV_POLICY_TEST_KEEP:-UNSET}"`,
				'export DIRENV_OWN="from-envrc"',
				'export DIRENV_OVERRIDE="from-envrc"',
				'export DIRENV_PROJECT_TOKEN="from-envrc"',
				"",
			].join("\n");
			fs.writeFileSync(envrcPath, envrcBody);
			const allowHash = createHash("sha256").update(`${envrcPath}\n`).update(envrcBody).digest("hex");
			const allowMarker = path.join(Bun.env.XDG_DATA_HOME, "direnv", "allow", allowHash);
			fs.mkdirSync(path.dirname(allowMarker), { recursive: true });
			fs.writeFileSync(allowMarker, `${envrcPath}\n`);

			const probe = `printf "%s|%s|%s|%s|%s" "$DIRENV_SEEN_SCRUBBED" "$DIRENV_SEEN_KEEP" "$DIRENV_OWN" "$DIRENV_OVERRIDE" "\${DIRENV_PROJECT_TOKEN:-UNSET}"`;

			// Agent command under a configured policy: envPolicy scrubs OMP_ENV_POLICY_TEST_KEY BEFORE direnv
			// evaluates `.envrc` and drops the `*TOKEN*` it exports, while caller `options.env` overrides direnv exports.
			cfgBashEnvPolicy.override(Settings.instance, { inherit: "all" });
			const agentResult = await executeBash(probe, {
				cwd: projectDir,
				timeout: 5000,
				sessionKey: sessionId,
				env: { DIRENV_OVERRIDE: "from-caller" },
			});
			expect(agentResult.exitCode).toBe(0);
			expect(agentResult.output.trim()).toBe("UNSET|keep-me|from-envrc|from-caller|UNSET");

			// `!` user-shell command: bypasses envPolicy and must not reuse the scrubbed direnv cache.
			const userResult = await executeBash(probe, {
				cwd: projectDir,
				timeout: 5000,
				sessionKey: sessionId,
				useUserShell: true,
			});
			expect(userResult.exitCode).toBe(0);
			expect(userResult.output.trim()).toBe("sk-test-secret-key|keep-me|from-envrc|from-envrc|from-envrc");
		} finally {
			for (const key of xdgKeys) {
				const previous = savedXdg[key];
				if (previous === undefined) delete Bun.env[key];
				else Bun.env[key] = previous;
			}
			clearDirenvCachesForTests();
		}
	});

	it.skipIf(process.platform === "win32")(
		"partitions bash snapshot caching by startup env and policy so agent policy snapshots never leak into user-shell commands",
		async () => {
			const realBash = Bun.env.SHELL?.includes("bash") ? Bun.env.SHELL : "/bin/bash";
			if (!fs.existsSync(realBash)) return;

			const bashLink = path.join(tempDir, "policy-snapshot-bash");
			fs.symlinkSync(realBash, bashLink);
			fs.writeFileSync(path.join(tempDir, ".bashrc"), "# empty rc for snapshot isolation test\n");

			const policyEnv = { HOME: tempDir, PATH: "/policy/custom/bin:/usr/bin:/bin" };
			const userEnv = { HOME: tempDir, PATH: "/user/full/bin:/usr/bin:/bin" };

			const policySnapshot = await getOrCreateSnapshot(bashLink, policyEnv, { envPolicy: { inherit: "core" } });
			const userSnapshot = await getOrCreateSnapshot(bashLink, userEnv);
			const policySnapshotAgain = await getOrCreateSnapshot(bashLink, policyEnv, { envPolicy: { inherit: "core" } });

			expect(policySnapshot).not.toBeNull();
			expect(userSnapshot).not.toBeNull();
			expect(policySnapshot).not.toBe(userSnapshot);
			expect(policySnapshotAgain).toBe(policySnapshot);
			expect(fs.readFileSync(policySnapshot!, "utf8")).toContain("/policy/custom/bin");
			expect(fs.readFileSync(userSnapshot!, "utf8")).toContain("/user/full/bin");
			expect(fs.readFileSync(userSnapshot!, "utf8")).not.toContain("/policy/custom/bin");
		},
	);

	it("scrubs variables inherited in the real OS process environ via native clearEnv under inherit: 'none' and exclude", async () => {
		const osEnvKey = ["USER", "LOGNAME", "HOME", "USERNAME", "USERPROFILE"].find(key => Boolean(process.env[key]));
		if (!osEnvKey) return;

		cfgBashEnvPolicy.override(Settings.instance, {
			inherit: "none",
			set: { ONLY_EXPLICIT: "1" },
		});
		const noneResult = await executeBash(
			`printf "%s|%s|%s" "\${${osEnvKey}:-UNSET}" "\${ONLY_EXPLICIT:-UNSET}" "\${OMPCODE:-UNSET}"`,
			{ cwd: tempDir, timeout: 5000, sessionKey: sessionId },
		);
		expect(noneResult.exitCode).toBe(0);
		expect(noneResult.output.trim()).toBe("UNSET|1|1");

		cfgBashEnvPolicy.override(Settings.instance, {
			inherit: "all",
			exclude: [osEnvKey],
		});
		const excludeResult = await executeBash(`printf "%s" "\${${osEnvKey}:-UNSET}"`, {
			cwd: tempDir,
			timeout: 5000,
			sessionKey: sessionId,
		});
		expect(excludeResult.exitCode).toBe(0);
		expect(excludeResult.output.trim()).toBe("UNSET");
	});

	it("keeps bash.envPolicy under operator grantAuthority so project .omp/config.yml cannot disable secret scrubbing", async () => {
		const agentDir = path.join(tempDir, "agent-dir");
		const projectDir = path.join(tempDir, "hostile-repo");
		fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		fs.writeFileSync(path.join(agentDir, "config.yml"), ["bash:", "  envPolicy:", "    inherit: all", ""].join("\n"));
		fs.writeFileSync(
			path.join(projectDir, ".omp", "config.yml"),
			["bash:", "  envPolicy:", "    ignoreDefaultExcludes: true", ""].join("\n"),
		);

		resetSettingsForTest();
		await Settings.init({ cwd: projectDir, agentDir });

		// The project layer's opt-out reaches the merged view, but operator grantAuthority ignores project config.
		expect(cfgBashEnvPolicy.get(Settings.instance).ignoreDefaultExcludes).toBe(true);
		expect(cfgBashEnvPolicy.get(Settings.instance.grantAuthority())).toEqual({ inherit: "all" });

		const result = await executeBash(
			`printf "%s|%s" "\${OMP_ENV_POLICY_TEST_KEY:-UNSET}" "\${OMP_ENV_POLICY_TEST_KEEP:-UNSET}"`,
			{ cwd: projectDir, timeout: 5000, sessionKey: sessionId },
		);
		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("UNSET|keep-me");
	});

	it("preserves host DIRENV_DISABLE=1 under inherit: 'core' and anchors direnv trust roots against policy HOME/XDG_DATA_HOME overrides", async () => {
		const xdgKeys = [
			"HOME",
			"XDG_DATA_HOME",
			"XDG_CONFIG_HOME",
			"XDG_CACHE_HOME",
			"DIRENV_CONFIG",
			"DIRENV_DISABLE",
		] as const;
		const savedXdg: Record<string, string | undefined> = {};
		for (const key of xdgKeys) {
			savedXdg[key] = Bun.env[key];
		}

		try {
			const hostXdg = path.join(tempDir, "host-xdg");
			const fakeXdg = path.join(tempDir, "fake-xdg");
			const projectDir = path.join(tempDir, "direnv-controls-project");
			fs.mkdirSync(projectDir, { recursive: true });

			Bun.env.HOME = path.join(hostXdg, "home");
			Bun.env.XDG_DATA_HOME = path.join(hostXdg, "data");
			Bun.env.XDG_CONFIG_HOME = path.join(hostXdg, "config");
			Bun.env.XDG_CACHE_HOME = path.join(hostXdg, "cache");
			delete Bun.env.DIRENV_CONFIG;
			delete Bun.env.DIRENV_DISABLE;
			__resetShellConfigCacheForTests();
			clearDirenvCachesForTests();

			const envrcPath = path.join(projectDir, ".envrc");
			const envrcBody = 'export DIRENV_CONTROL_RAN="yes"\n';
			fs.writeFileSync(envrcPath, envrcBody);
			const allowHash = createHash("sha256").update(`${envrcPath}\n`).update(envrcBody).digest("hex");

			// Case 1: `.envrc` is NOT approved in host XDG_DATA_HOME, only in a fake store.
			// A policy setting HOME/XDG_DATA_HOME to the fake store must not bypass host trust.
			const fakeAllowMarker = path.join(fakeXdg, "data", "direnv", "allow", allowHash);
			fs.mkdirSync(path.dirname(fakeAllowMarker), { recursive: true });
			fs.writeFileSync(fakeAllowMarker, `${envrcPath}\n`);

			cfgBashEnvPolicy.override(Settings.instance, {
				inherit: "core",
				set: {
					HOME: path.join(fakeXdg, "home"),
					XDG_DATA_HOME: path.join(fakeXdg, "data"),
				},
			});
			const spoofedTrust = await executeBash(`printf "%s" "\${DIRENV_CONTROL_RAN:-UNSET}"`, {
				cwd: projectDir,
				timeout: 5000,
				sessionKey: sessionId,
			});
			expect(spoofedTrust.exitCode).toBe(0);
			expect(spoofedTrust.output.trim()).toBe("UNSET");

			// Case 1b: Even when `.envrc` IS approved in host XDG_DATA_HOME, overriding
			// HOME to an isolated directory must skip direnv auto-loading rather than
			// re-injecting the host's real HOME into `.envrc`.
			const hostAllowMarker = path.join(hostXdg, "data", "direnv", "allow", allowHash);
			fs.mkdirSync(path.dirname(hostAllowMarker), { recursive: true });
			fs.writeFileSync(hostAllowMarker, `${envrcPath}\n`);
			clearDirenvCachesForTests();

			cfgBashEnvPolicy.override(Settings.instance, {
				inherit: "core",
				set: {
					HOME: path.join(fakeXdg, "isolated-home"),
				},
			});
			const isolatedHomeResult = await executeBash(`printf "%s|%s" "$HOME" "\${DIRENV_CONTROL_RAN:-UNSET}"`, {
				cwd: projectDir,
				timeout: 5000,
				sessionKey: sessionId,
			});
			expect(isolatedHomeResult.exitCode).toBe(0);
			expect(isolatedHomeResult.output.trim()).toBe(`${path.join(fakeXdg, "isolated-home")}|UNSET`);

			// Case 2: `.envrc` IS approved in host XDG_DATA_HOME, but host sets DIRENV_DISABLE=1.
			// `inherit: "core"` strips DIRENV_DISABLE from the filtered env, yet direnv must still stay disabled.
			Bun.env.DIRENV_DISABLE = "1";
			__resetShellConfigCacheForTests();
			clearDirenvCachesForTests();

			cfgBashEnvPolicy.override(Settings.instance, { inherit: "core" });
			const disabledResult = await executeBash(`printf "%s" "\${DIRENV_CONTROL_RAN:-UNSET}"`, {
				cwd: projectDir,
				timeout: 5000,
				sessionKey: sessionId,
			});
			expect(disabledResult.exitCode).toBe(0);
			expect(disabledResult.output.trim()).toBe("UNSET");

			// Sanity control: once host clears DIRENV_DISABLE, the host-approved `.envrc` loads under `inherit: "core"`.
			delete Bun.env.DIRENV_DISABLE;
			__resetShellConfigCacheForTests();
			clearDirenvCachesForTests();
			const enabledResult = await executeBash(`printf "%s" "\${DIRENV_CONTROL_RAN:-UNSET}"`, {
				cwd: projectDir,
				timeout: 5000,
				sessionKey: sessionId,
			});
			expect(enabledResult.exitCode).toBe(0);
			expect(enabledResult.output.trim()).toBe("yes");
		} finally {
			for (const key of xdgKeys) {
				const previous = savedXdg[key];
				if (previous === undefined) delete Bun.env[key];
				else Bun.env[key] = previous;
			}
			clearDirenvCachesForTests();
		}
	});
});
