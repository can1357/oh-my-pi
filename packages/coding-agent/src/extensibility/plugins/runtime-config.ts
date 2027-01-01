import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isDeveloperPluginStateInTestRunner } from "@oh-my-pi/pi-utils";
import { replaceFileAtomically } from "../../utils/atomic-file";
import type { PluginRuntimeConfig } from "./types";

/** Normalizes persisted plugin runtime config across legacy lockfile shapes. */
export function normalizePluginRuntimeConfig(config: Partial<PluginRuntimeConfig>): PluginRuntimeConfig {
	return {
		plugins: config.plugins ?? {},
		settings: config.settings ?? {},
	};
}

/**
 * Write a plugin runtime lockfile readable only by its owner.
 *
 * The lockfile holds plugin settings, and a setting a plugin marks `secret` is
 * a credential the user asked to be masked. The config is staged in a fresh
 * 0600 sibling and renamed over the lockfile, so the credential never lands in
 * an older, wider-mode inode another account may already hold open. The
 * sibling's name is new and `wx` refuses any entry already there, a link too,
 * so the write never goes through one. A `bun test` process does not write a
 * lockfile that resolves into the developer's plugin state, such as one whose
 * directory links there (see isDeveloperPluginStateInTestRunner).
 */
export async function writePluginRuntimeConfig(lockPath: string, config: PluginRuntimeConfig): Promise<void> {
	if (isDeveloperPluginStateInTestRunner(lockPath)) return;
	await fs.mkdir(path.dirname(lockPath), { recursive: true });
	const tmpPath = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		await fs.writeFile(tmpPath, JSON.stringify(config, null, 2), { mode: 0o600, flag: "wx" });
		await replaceFileAtomically(tmpPath, lockPath);
	} finally {
		await fs.rm(tmpPath, { force: true }).catch(() => {});
	}
}
