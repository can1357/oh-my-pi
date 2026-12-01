import { afterEach, beforeEach, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getCapability } from "@oh-my-pi/pi-coding-agent/capability";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import type { LoadContext } from "@oh-my-pi/pi-coding-agent/capability/types";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeWithSettings } from "@oh-my-pi/pi-coding-agent/discovery";
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { __closeExtensionParseCacheForTests } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { __resetDirsFromEnvForTests, removeSyncWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "./settings-test-state";

// setAgentDir() rewrites the agent/profile keys; restore them all so later test files see the original resolver.
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR"] as const;

export function writeFile(filePath: string, content: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content);
}

/** Loads one provider of a capability directly, bypassing cross-provider dedup. */
export async function loadProvider<T>(capabilityId: string, providerId: string, ctx: LoadContext): Promise<T[]> {
	const provider = getCapability(capabilityId)?.providers.find(p => p.id === providerId);
	if (!provider) throw new Error(`${providerId} provider missing for ${capabilityId}`);
	const result = await (provider.load as (ctx: LoadContext) => Promise<{ items: T[] }>)(ctx);
	return result.items;
}

export interface DiscoveryDirs {
	root: string;
	home: string;
	project: string;
}

/**
 * Per-test temp root holding `home/` (agent dir `home/.omp/agent`) and a git `project/`.
 * `isolateHome` points HOME and os.homedir() at `home/`; `settings` binds in-memory settings for `project/`.
 */
export function useDiscoveryDirs(prefix: string, { isolateHome = true, settings = true } = {}): DiscoveryDirs {
	const dirs: DiscoveryDirs = { root: "", home: "", project: "" };
	let saved: (string | undefined)[] = [];
	let releaseSettings: (() => void) | undefined;
	beforeEach(async () => {
		saved = ENV_KEYS.map(key => process.env[key]);
		resetSettingsForTest();
		clearClaudePluginRootsCache();
		dirs.root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		dirs.home = path.join(dirs.root, "home");
		dirs.project = path.join(dirs.root, "project");
		fs.mkdirSync(dirs.home, { recursive: true });
		fs.mkdirSync(path.join(dirs.project, ".git"), { recursive: true });
		if (isolateHome) {
			process.env.HOME = dirs.home;
			vi.spyOn(os, "homedir").mockReturnValue(dirs.home);
		}
		setAgentDir(path.join(dirs.home, ".omp", "agent"));
		if (settings)
			releaseSettings = initializeWithSettings(await Settings.init({ inMemory: true, cwd: dirs.project }));
		// Settings init probes the project; drop what it cached so files written by the test are seen.
		clearFsCache();
	});
	afterEach(() => {
		releaseSettings?.();
		releaseSettings = undefined;
		resetSettingsForTest();
		clearClaudePluginRootsCache();
		clearFsCache();
		vi.restoreAllMocks();
		ENV_KEYS.forEach((key, i) => restoreEnvValue(key, saved[i]));
		__resetDirsFromEnvForTests();
		// Loaded tool fixtures open the legacy extension parse cache under the temp HOME; Windows can't remove it while open.
		__closeExtensionParseCacheForTests();
		removeSyncWithRetries(dirs.root);
	});
	return dirs;
}
