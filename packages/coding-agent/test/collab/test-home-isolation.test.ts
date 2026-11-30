/**
 * Contract: collab tests never leak guest replica `.jsonl` files or host
 * discovery sockets into the developer's real `~/.omp`.
 * `installInMemoryRelay()` redirects an unmocked `os.homedir()` into a
 * per-install temp directory (while preserving an explicit `setAgentDir()`
 * override or caller-owned `os.homedir()` spy) and `uninstallInMemoryRelay()`
 * removes that temp directory.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { collabHostsRuntimeDir, listCollabHosts } from "@oh-my-pi/pi-coding-agent/collab/registry";
import * as utils from "@oh-my-pi/pi-utils";
import {
	directoryExists,
	getAgentDir,
	getConfigDirName,
	getConfigRootDir,
	getRunDir,
	pathIsWithin,
	refreshDirsFromEnv,
	removeWithRetries,
	setAgentDir,
} from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "../helpers/settings-test-state";
import { guestContext, hostContext, RELAY_URL } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const REAL_HOMEDIR = os.homedir();
const ISOLATED_DIR_ENV_KEYS = [
	"OMP_PROFILE",
	"PI_PROFILE",
	"OMP_CODING_AGENT_DIR",
	"PI_CODING_AGENT_DIR",
	"OMP_CONFIG_DIR",
	"PI_CONFIG_DIR",
] as const;
const ORIGINAL_DIR_ENV = new Map(ISOLATED_DIR_ENV_KEYS.map(key => [key, process.env[key] ?? Bun.env[key]]));
const realConfigDir = path.join(REAL_HOMEDIR, getConfigDirName());
const cleanupPaths: string[] = [];

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	cleanupPaths.push(dir);
	return dir;
}

beforeEach(() => {
	for (const key of ISOLATED_DIR_ENV_KEYS) restoreEnvValue(key, undefined);
	utils.__resetDirsFromEnvForTests();
});

afterEach(async () => {
	uninstallInMemoryRelay();
	vi.restoreAllMocks();
	for (const [key, value] of ORIGINAL_DIR_ENV) restoreEnvValue(key, value);
	utils.__resetDirsFromEnvForTests();
	for (const target of cleanupPaths.splice(0)) await removeWithRetries(target);
});

describe("collab test home isolation", () => {
	it("isolates host discovery and guest replicas inside installInMemoryRelay's temp home and removes it on uninstall", async () => {
		const customAgentDir = path.join(await tempDir("omp-collab-agent-override-"), "agent");
		setAgentDir(customAgentDir);

		installInMemoryRelay();
		const isolatedHome = os.homedir();
		expect(isolatedHome).not.toBe(REAL_HOMEDIR);
		expect(pathIsWithin(os.tmpdir(), isolatedHome)).toBe(true);
		expect(getAgentDir()).toBe(customAgentDir);
		expect(getConfigRootDir()).toBe(path.join(isolatedHome, getConfigDirName()));
		// Repeated install within one test reuses the same temp home instead of leaking directories.
		installInMemoryRelay();
		expect(os.homedir()).toBe(isolatedHome);

		const host = new CollabHost(hostContext());
		let replicaPath = "";
		const guest = new CollabGuestLink(
			guestContext({
				session: {
					switchSession: async (file: string) => {
						replicaPath = file;
						return true;
					},
				},
			}),
		);
		try {
			await host.start(RELAY_URL);
			await guest.join(host.link);

			expect(pathIsWithin(path.join(isolatedHome, getConfigDirName(), "collab"), replicaPath)).toBe(true);
			expect(pathIsWithin(realConfigDir, replicaPath, { throughMissing: true })).toBe(false);
			expect(await Bun.file(replicaPath).exists()).toBe(true);
			const runtimeDir = collabHostsRuntimeDir();
			// Discovery follows the shared run root (XDG-pinned into the temp home
			// by the relay helper), never a hard-coded config-root path.
			expect(runtimeDir).toBe(path.join(getRunDir(), "collab-hosts"));
			expect(pathIsWithin(realConfigDir(), runtimeDir, { throughMissing: true })).toBe(false);
			const hosts = await listCollabHosts();
			expect(hosts.map(entry => entry.instanceId)).toContain(host.instanceId);
		} finally {
			await guest.leave("test done").catch(() => {});
			await host.stop("test done");
		}

		uninstallInMemoryRelay();
		expect(os.homedir()).toBe(REAL_HOMEDIR);
		expect(getConfigRootDir()).toBe(realConfigDir);
		expect(await directoryExists(isolatedHome)).toBe(false);
	});

	it("preserves a caller-owned os.homedir() spy across installInMemoryRelay and uninstallInMemoryRelay", async () => {
		const callerHome = await tempDir("omp-caller-home-");
		const homedirSpy = spyOn(os, "homedir").mockReturnValue(callerHome);
		refreshDirsFromEnv();

		installInMemoryRelay();
		expect(os.homedir()).toBe(callerHome);
		expect(getConfigRootDir()).toBe(path.join(callerHome, getConfigDirName()));
		uninstallInMemoryRelay();
		expect(os.homedir()).toBe(callerHome);
		expect(await directoryExists(callerHome)).toBe(true);

		homedirSpy.mockRestore();
		refreshDirsFromEnv();
	});
});
