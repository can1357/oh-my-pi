import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { getEnabledPlugins } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { TempDir } from "@oh-my-pi/pi-utils";
import { declarePlugins, installPlugins, lockPlugins } from "./helpers/Ucodingagen30";

afterEach(clearClaudePluginRootsCache);

// POSIX mode bits do not deny reads to root and are not enforced on Windows.
const skipPermissionTests = process.platform === "win32" || process.getuid?.() === 0;

async function checkDenial(deny: "root" | "plugin"): Promise<void> {
	using dir = TempDir.createSync("@omp-plugin-denied-");
	const cwd = dir.join("project");
	const home = dir.join("home");
	const root = dir.join("home", ".omp", "plugins");
	await fs.mkdir(cwd);
	await installPlugins(root, "a", "b");
	await lockPlugins(root, "a", "b");
	const manifest = await declarePlugins(root, "a", "b");
	const denied = deny === "root" ? manifest : path.join(root, "node_modules", "b", "package.json");
	await fs.chmod(denied, 0o000);
	try {
		const plugins = await getEnabledPlugins(cwd, { home });
		expect(plugins.map(plugin => plugin.name)).toEqual(deny === "root" ? [] : ["a"]);
	} finally {
		await fs.chmod(denied, 0o600);
	}
}

test.skipIf(skipPermissionTests)("skips an unreadable plugin root instead of failing collection", () =>
	checkDenial("root"),
);
test.skipIf(skipPermissionTests)("keeps readable siblings of a denied plugin", () => checkDenial("plugin"));
