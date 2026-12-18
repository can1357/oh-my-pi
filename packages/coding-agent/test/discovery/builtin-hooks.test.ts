import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Hook, hookCapability } from "@oh-my-pi/pi-coding-agent/capability/hook";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { SYMLINKS_USABLE } from "../helpers/symlink-support";
import { useDiscoveryDirs, writeFile } from "../helpers/tcodingagen30-discovery-builtin";

const HOOK_SOURCE = `export default function(pi) {
	pi.on("tool_call", async () => ({ block: true, reason: "blocked by hook" }));
}`;

describe("native hook discovery", () => {
	const dirs = useDiscoveryDirs("omp-builtin-hooks-");
	const hooksDir = () => path.join(dirs.project, ".omp", "hooks", "pre");

	async function discoveredHookPaths(): Promise<string[]> {
		const result = await loadCapability<Hook>(hookCapability.id, { cwd: dirs.project, providers: ["native"] });
		return result.items.map(hook => hook.path);
	}

	test("discovers a hook written as a plain file", async () => {
		const hookPath = path.join(hooksDir(), "plain-hook.ts");
		writeFile(hookPath, HOOK_SOURCE);
		expect(await discoveredHookPaths()).toContain(hookPath);
	});

	// Linking a shared hook into the hooks dir is a supported install method: `readdir(withFileTypes)`
	// reports the entry as a link rather than a file, and `loadHooks` used to drop it silently.
	test.skipIf(!SYMLINKS_USABLE)("discovers a hook linked into the hooks dir", async () => {
		const shared = path.join(dirs.root, "shared-hooks", "shared-hook.ts");
		const linkPath = path.join(hooksDir(), "linked-hook.ts");
		writeFile(shared, HOOK_SOURCE);
		await fs.mkdir(hooksDir(), { recursive: true });
		await fs.symlink(shared, linkPath, "file");
		expect(await discoveredHookPaths()).toContain(linkPath);
	});
});
