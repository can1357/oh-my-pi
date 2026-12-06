import { afterEach, describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { cfgWebSearchEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const STOP = "stop after session options";

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => clearOmpExtensionCliRoots());

/** Runs startup for `argv` and returns the options the first session would be created with. */
async function startupOptions(argv: string[]): Promise<{ options: CreateAgentSessionOptions; settings: Settings }> {
	using tempDir = TempDir.createSync("@omp-no-web-search-");
	const authStorage = createInMemoryAuthStorage();
	const parsed = parseArgs(argv);
	Object.assign(parsed, {
		noExtensions: true,
		noSkills: true,
		noRules: true,
		noTools: true,
		noLsp: true,
		sessionDir: tempDir.path(),
	});
	let captured: CreateAgentSessionOptions | undefined;
	try {
		await expect(
			runRootCommand(parsed, argv, {
				discoverAuthStorage: async () => authStorage,
				settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
				createAgentSession: async options => {
					captured = options;
					throw new Error(STOP);
				},
			}),
		).rejects.toThrow(STOP);
	} finally {
		authStorage.close();
	}
	if (!captured?.settings) throw new Error("Expected startup to create a session");
	return { options: captured, settings: captured.settings };
}

describe("--no-web-search", () => {
	it("turns web_search off for the run; without it the setting stays on", async () => {
		expect(cfgWebSearchEnabled.get((await startupOptions(["--no-web-search", "-p", "hi"])).settings)).toBe(false);
		expect(cfgWebSearchEnabled.get((await startupOptions(["-p", "hi"])).settings)).toBe(true);
	});
});
