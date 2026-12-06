import { afterEach, describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const STOP = "stop after the first session";

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => clearOmpExtensionCliRoots());

/** Runs startup for `argv`, hands the first session's options to `onSession`, then stops before the run. */
async function runStartup(
	argv: string[],
	onSession: (options: CreateAgentSessionOptions) => Promise<void>,
): Promise<void> {
	const authStorage = createInMemoryAuthStorage();
	const parsed = parseArgs(argv);
	// `noSession` keeps startup on an in-memory SessionManager: a persistent one takes the process-global
	// session lease and writes a draft marker that nothing here would release.
	Object.assign(parsed, { noExtensions: true, noSkills: true, noRules: true, noLsp: true, noSession: true });
	try {
		await expect(
			runRootCommand(parsed, argv, {
				discoverAuthStorage: async () => authStorage,
				settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
				createAgentSession: async (options = {}) => {
					await onSession(options);
					throw new Error(STOP);
				},
			}),
		).rejects.toThrow(STOP);
	} finally {
		authStorage.close();
	}
}

/** Creates the first session from the options startup built for `argv`; returns every tool name the model can reach. */
async function startupToolNames(argv: string[]): Promise<string[]> {
	using agentDir = TempDir.createSync("@omp-headless-tools-");
	let toolNames: string[] | undefined;
	await runStartup(argv, async options => {
		const { session } = await createAgentSession({
			...options,
			agentDir: agentDir.path(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			contextFiles: [],
			enableMCP: false,
			skipPythonPreflight: true,
		});
		try {
			toolNames = session.getEnabledToolNames();
		} finally {
			await session.dispose();
		}
	});
	if (!toolNames) throw new Error("Expected startup to create a session");
	return toolNames;
}

describe("--no-web-search", () => {
	it("leaves web_search out of the session's tools; without the flag the session offers it", async () => {
		expect(await startupToolNames(["--no-web-search", "-p", "hi"])).not.toContain("web_search");
		expect(await startupToolNames(["-p", "hi"])).toContain("web_search");
	}, 60_000);
});
