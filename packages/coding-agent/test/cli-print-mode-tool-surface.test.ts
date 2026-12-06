import { afterEach, describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { cfgTodoEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const STOP = "stop after session options";

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => clearOmpExtensionCliRoots());

/** Runs startup for `argv` and returns the options the first session would be created with. */
async function startupOptions(argv: string[]): Promise<{ options: CreateAgentSessionOptions; settings: Settings }> {
	using tempDir = TempDir.createSync("@omp-print-tools-");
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

describe("print mode tool surface", () => {
	it("drops todo and marks the session as a print run", async () => {
		const { options, settings } = await startupOptions(["-p", "hi"]);
		expect(cfgTodoEnabled.get(settings)).toBe(false);
		expect(options.printMode).toBe(true);
	});

	it("keeps todo when --tools names it", async () => {
		const { settings } = await startupOptions(["--tools", "read,todo", "-p", "hi"]);
		expect(cfgTodoEnabled.get(settings)).toBe(true);
	});

	it("leaves RPC sessions alone", async () => {
		const { options, settings } = await startupOptions(["--mode", "rpc"]);
		expect(cfgTodoEnabled.get(settings)).toBe(true);
		expect(options.printMode).toBe(false);
	});
});
