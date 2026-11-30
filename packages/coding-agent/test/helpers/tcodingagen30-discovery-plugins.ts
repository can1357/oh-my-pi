import { afterEach, beforeEach, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { enableProvider } from "@oh-my-pi/pi-coding-agent/capability";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { clearAgentPluginRootCache } from "@oh-my-pi/pi-coding-agent/discovery/agent-plugin-format";
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { __resetDirsFromEnvForTests, getPluginsDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";

const ENV_KEYS = ["HOME", "USERPROFILE", "OMP_PROFILE", "PI_PROFILE", "PI_CODING_AGENT_DIR"] as const;

/** Clears every plugin-discovery cache (registry roots, agent-plugin roots, fs). */
export function clearDiscoveryCaches(): void {
	clearClaudePluginRootsCache();
	clearAgentPluginRootCache();
	clearFsCache();
}

/**
 * Registers hooks giving each test a fresh realpath'd temp HOME (env + os.homedir)
 * and an agent dir at `<home>/.omp/agent`, restoring env, dirs and caches afterwards.
 */
export function useTempHome(prefix: string): { readonly home: string } {
	const state = { home: "" };
	const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
	beforeEach(async () => {
		clearDiscoveryCaches();
		for (const key of ENV_KEYS) saved[key] = process.env[key];
		state.home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
		process.env.HOME = state.home;
		process.env.USERPROFILE = state.home;
		vi.spyOn(os, "homedir").mockReturnValue(state.home);
		setAgentDir(path.join(state.home, ".omp", "agent"));
		enableProvider("claude-plugins");
	});
	afterEach(async () => {
		clearDiscoveryCaches();
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) {
			const value = saved[key];
			if (value === undefined) {
				delete process.env[key];
				delete Bun.env[key];
			} else {
				process.env[key] = value;
				Bun.env[key] = value;
			}
		}
		enableProvider("claude-plugins");
		__resetDirsFromEnvForTests();
		await removeWithRetries(state.home);
	});
	return state;
}

/** Writes each `relative path → content` under `root`, creating parent directories. */
export async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
	await Promise.all(Object.entries(files).map(([rel, content]) => Bun.write(path.join(root, rel), content)));
}

/** SKILL.md text with the given frontmatter lines (or name/description pair). */
export function skillMd(frontmatter: string, body = "Body"): string {
	return `---\n${frontmatter}\n---\n${body}\n`;
}

/**
 * Writes `<home>/.omp/plugins/installed_plugins.json`. A string value is shorthand
 * for one user-scope entry installed at that path; arrays are written verbatim.
 */
export async function writeRegistry(
	home: string,
	plugins: Record<string, string | Record<string, unknown>[]>,
): Promise<string> {
	const file = path.join(getPluginsDir(home), "installed_plugins.json");
	const entries: Record<string, Record<string, unknown>[]> = {};
	for (const id in plugins) {
		const value = plugins[id];
		entries[id] = typeof value === "string" ? [{ scope: "user", installPath: value, version: "1.0.0" }] : value;
	}
	await Bun.write(file, JSON.stringify({ version: 2, plugins: entries }));
	return file;
}
