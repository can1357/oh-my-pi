import { afterEach, describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { isProviderEnabled } from "@oh-my-pi/pi-coding-agent/capability";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { createAcpSessionFactory, runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const STOP = "stop after the first session";

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => clearOmpExtensionCliRoots());

/**
 * Runs startup for `argv` with `settings` configured, hands the first session's options to `onSession`, then stops
 * before the run.
 */
async function runStartup(
	argv: string[],
	settings: Readonly<Record<string, unknown>>,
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
				settings: Settings.isolated({ "marketplace.autoUpdate": "off", ...settings }),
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
	await runStartup(argv, {}, async options => {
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

/** Writes an extension that registers its own boolean `--no-web-search`, shadowing the built-in flag. */
async function writeNoWebSearchExtension(dir: TempDir): Promise<string> {
	const extensionPath = dir.join("no-web-search-extension.ts");
	await Bun.write(
		extensionPath,
		`export default function (pi) { pi.registerFlag("no-web-search", { type: "boolean" }); }`,
	);
	return extensionPath;
}

describe("startup failure", () => {
	it("leaves discovery unbound from the discarded startup settings", async () => {
		await runStartup(["-p", "hi"], { disabledProviders: ["claude"] }, async () => {
			expect(isProviderEnabled("claude")).toBe(false);
		});
		expect(isProviderEnabled("claude")).toBe(true);
	}, 60_000);
});

describe("--no-web-search", () => {
	it("leaves web_search out of the session's tools; without the flag the session offers it", async () => {
		expect(await startupToolNames(["--no-web-search", "-p", "hi"])).not.toContain("web_search");
		expect(await startupToolNames(["-p", "hi"])).toContain("web_search");
	}, 60_000);

	it("keeps web_search when an extension's flag owns --no-web-search", async () => {
		using dir = TempDir.createSync("@omp-no-web-search-ext-");
		const extension = await writeNoWebSearchExtension(dir);
		expect(await startupToolNames(["-e", extension, "--no-web-search", "-p", "hi"])).toContain("web_search");
	}, 60_000);

	it("applies per ACP session, unless the session's extension owns the flag", async () => {
		using dir = TempDir.createSync("@omp-acp-no-web-search-");
		const extension = await writeNoWebSearchExtension(dir);
		const authStorage = createInMemoryAuthStorage();
		const argv = ["--no-web-search"];
		const acpSessionToolNames = async (extensionPaths: string[]): Promise<string[]> => {
			const open = createAcpSessionFactory({
				baseOptions: {
					agentDir: dir.join("agent"),
					model: getBundledModel("openai", "gpt-4o-mini"),
					disableExtensionDiscovery: true,
					additionalExtensionPaths: extensionPaths,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					rules: [],
					enableLsp: false,
					skipPythonPreflight: true,
				},
				settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
				sessionDir: dir.join("sessions"),
				authStorage,
				modelRegistry: new ModelRegistry(authStorage),
				parsedArgs: parseArgs(argv),
				rawArgs: argv,
				createSession: createAgentSession,
			});
			const { session } = await open(dir.path());
			try {
				return session.getEnabledToolNames();
			} finally {
				await session.dispose();
			}
		};
		try {
			expect(await acpSessionToolNames([])).not.toContain("web_search");
			expect(await acpSessionToolNames([extension])).toContain("web_search");
		} finally {
			authStorage.close();
		}
	}, 60_000);
});
