import { vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { all as allSettings, Setting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SshProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/ssh-protocol";
import { VaultProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/vault-protocol";
import { ovnfsCommand } from "@oh-my-pi/pi-coding-agent/task/settings";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { gitlab } from "@oh-my-pi/pi-coding-agent/utils/gitlab";
import * as xaiSearch from "@oh-my-pi/pi-coding-agent/web/search/providers/xai";
import * as piUtils from "@oh-my-pi/pi-utils";
import { __resetShellConfigCacheForTests } from "@oh-my-pi/pi-utils/procmgr";
import { restoreEnvValue } from "./settings-test-state";

/** `<workstation>` facts the system prompt renders through `getEnvironmentInfo()`. */
const PLATFORM = "linux";
const RELEASE = "6.1.0-snapshot";
const ARCH = "x64";

/**
 * Binaries looked up on PATH whose presence changes a request: `gh` (issue:// and pr://, and the GitHub tool),
 * `glab` (mr://), `ssh` (ssh://), `ovnfs` (separate-checkout guidance) and `obsidian` (vault://). Pinned absent.
 */
const PINNED_ABSENT: readonly string[] = ["gh", "glab", "ssh", "ovnfs", "obsidian"];

/**
 * Variables read on every build of a request: the system prompt (`NULL_PROMPT`, `PI_INTENT_PROMPT`), the edit
 * mode behind the `read` description (`PI_STRICT_EDIT_MODE`), the `bash` description (`PI_NO_PTY`), Responses
 * chaining (`PI_OPENAI_STATEFUL`), cache retention (`PI_CACHE_RETENTION`) and OpenRouter routing
 * (`PI_OPENROUTER_RESPONSES`), and the variables that move Oh My Pi's config, agent and data directories away
 * from the home directory. Pinned unset.
 */
const UNSET_ENV = [
	"NULL_PROMPT",
	"PI_INTENT_PROMPT",
	"PI_STRICT_EDIT_MODE",
	"PI_NO_PTY",
	"PI_OPENAI_STATEFUL",
	"PI_CACHE_RETENTION",
	"PI_OPENROUTER_RESPONSES",
	"PI_CODING_AGENT_DIR",
	"PI_CONFIG_DIR",
	"OMP_PROFILE",
	"PI_PROFILE",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
] as const;

/**
 * Switches the native shell reads, from the session's shell environment before the process's own, to list the
 * in-process utilities in the `bash` description. Pinned off.
 */
const SHELL_SWITCHES_OFF: Readonly<Record<string, string>> = {
	PI_DISABLE_UUTILS_BUILTINS: "0",
	PI_DISABLE_UUTILS_DESTRUCTIVE: "0",
	PI_DISABLE_RM_BUILTIN: "0",
	PI_DISABLE_MV_BUILTIN: "0",
	PI_DISABLE_NOHUP_BUILTIN: "0",
	PI_DISABLE_TIMEOUT_BUILTIN: "0",
};

/** Read once when a module loads, so no per-call pin reaches them: the run refuses a host that sets them. */
const LOAD_TIME_ENV = ["PI_NO_STRICT"] as const;

/** Taken before any pin, so the record and unpinned lookups read the real PATH. */
const realWhich = piUtils.$which;
let hostFactsRecorded = false;

/**
 * Writes this process's real host facts to stderr, once, before its first pins, so a run's log shows how its
 * host differs from the pinned one. Only presence is printed: no path, value or credential.
 */
function recordHostFacts(): void {
	if (hostFactsRecorded) return;
	hostFactsRecorded = true;
	const isSet = (key: string | undefined) => key !== undefined && process.env[key] !== undefined;
	const facts = {
		pid: process.pid,
		platform: os.platform(),
		release: os.release(),
		arch: os.arch(),
		onPath: Object.fromEntries(PINNED_ABSENT.map(command => [command, realWhich(command) !== null])),
		setEnv: [...UNSET_ENV, ...Object.keys(SHELL_SWITCHES_OFF), ...LOAD_TIME_ENV].filter(isSet),
		setSettingEnv: allSettings().flatMap(setting => (isSet(setting.envName) ? [setting.envName] : [])),
		providerKeys: Object.keys(process.env).filter(key => key.endsWith("_API_KEY")),
		homeConfig: [".omp", ".agent", ".agents", ".claude", ".codex", ".gemini"].filter(name =>
			fs.existsSync(path.join(os.homedir(), name)),
		),
	};
	process.stderr.write(`snapshot-host: real host facts before pins ${JSON.stringify(facts)}\n`);
}

export interface SnapshotHostOptions {
	/** An empty directory to stand in for the home directory, which user-level discovery reads. */
	home: string;
}

/**
 * Fixes every host fact that reaches the request bodies of the append-only test's sessions, so the unbound-model
 * control snapshots read the same on any host:
 * - `os.platform()`, `os.release()` and `os.arch()`, which the system prompt's `<workstation>` block renders;
 * - `os.homedir()` and `HOME`, where context, rule, prompt and agent discovery read user-level files (`~/.agent`,
 *   `~/.agents`, `~/.claude` and the like), and Oh My Pi's config and agent directories, re-resolved under it;
 * - the PATH lookups of {@link PINNED_ABSENT}, through `$which` and `github.available()`/`gitlab.available()`,
 *   and vault://'s system-prompt line, which also reads a cached Obsidian path;
 * - every setting backed by an environment variable (`Setting.envValue()`), such as `PI_EDIT_VARIANT`,
 *   `PI_INTENT_TRACING`, `PI_PY` and `PI_JS`;
 * - xAI search availability in the `web_search` description, which a provider key in the environment turns on;
 * - the variables of {@link UNSET_ENV}, and the shell switches of {@link SHELL_SWITCHES_OFF}.
 * The test and its restart process both call this, so each process builds requests from the same facts; each
 * records its real facts once first. Call the returned function in a `finally` to restore the real host.
 */
export function pinSnapshotHost({ home }: SnapshotHostOptions): () => void {
	recordHostFacts();
	const loadTime = LOAD_TIME_ENV.filter(key => process.env[key] !== undefined);
	if (loadTime.length > 0) {
		throw new Error(`Unset ${loadTime.join(", ")}: each is read once at module load, so no pin can fix it`);
	}
	const env = [...UNSET_ENV, "HOME"].map(key => [key, process.env[key]] as const);
	const restoreDirs = piUtils.__saveDirsForTests();
	const getShellConfig = Settings.prototype.getShellConfig;
	const spies: Array<{ mockRestore(): void }> = [
		vi.spyOn(os, "platform").mockReturnValue(PLATFORM),
		vi.spyOn(os, "release").mockReturnValue(RELEASE),
		vi.spyOn(os, "arch").mockReturnValue(ARCH),
		vi.spyOn(os, "homedir").mockReturnValue(home),
		vi
			.spyOn(piUtils, "$which")
			.mockImplementation((command, options) =>
				PINNED_ABSENT.includes(command) ? null : realWhich(command, options),
			),
		vi.spyOn(github, "available").mockReturnValue(false),
		vi.spyOn(gitlab, "available").mockReturnValue(false),
		vi.spyOn(VaultProtocolHandler.prototype, "promptDoc").mockReturnValue(undefined),
		vi.spyOn(Setting.prototype, "envValue").mockReturnValue(undefined),
		vi.spyOn(xaiSearch, "xSearchAvailable").mockReturnValue(false),
		vi.spyOn(Settings.prototype, "getShellConfig").mockImplementation(function (this: Settings) {
			const config = getShellConfig.call(this);
			return { ...config, env: { ...config.env, ...SHELL_SWITCHES_OFF } };
		}),
	];
	for (const [key] of env) restoreEnvValue(key, undefined);
	restoreEnvValue("HOME", home);
	piUtils.__resetDirsFromEnvForTests();
	__resetShellConfigCacheForTests();
	const restore = () => {
		for (const [key, value] of env) restoreEnvValue(key, value);
		for (const spy of spies) spy.mockRestore();
		restoreDirs();
		__resetShellConfigCacheForTests();
	};
	// Modules that import `$which` by name must read the pin too; a host with ssh or ovnfs proves it.
	const unpinned = [
		new SshProtocolHandler().promptDoc() !== undefined && "ssh://",
		ovnfsCommand() !== undefined && "ovnfs",
	].filter(Boolean);
	if (unpinned.length > 0) {
		restore();
		throw new Error(`The $which pin did not reach ${unpinned.join(", ")}`);
	}
	return restore;
}
