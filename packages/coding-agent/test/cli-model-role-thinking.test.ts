import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

// Regression: `--model` used to record the `default` role without its effort,
// so cycling back into that role with ctrl+p ran at the previous role's effort.
describe("--model role override thinking suffix", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = path.join(os.tmpdir(), `pi-cli-role-thinking-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), {
			settings: Settings.isolated(),
		});
	});

	afterAll(() => {
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function overriddenDefaultRole(cliArgs: string[]): Promise<string | undefined> {
		const model = getBundledModel("anthropic", "claude-opus-4-5");
		if (!model) throw new Error("expected claude-opus-4-5 to be bundled");
		authStorage.keys.setRuntime(model.provider, "test-key");
		const settings = Settings.isolated();
		settings.setModelRole("default", `${model.provider}/${model.id}:high`);
		// Guards the test run: a resolution failure would exit the process.
		vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
			throw new Error(`buildSessionOptions unexpectedly exited with ${code}`);
		});

		await buildSessionOptions(parseArgs(cliArgs), [], SessionManager.inMemory(), modelRegistry, settings);

		return settings.getModelRole("default");
	}

	const opus = "anthropic/claude-opus-4-5";
	test.each([
		["suffix only", `${opus}:low`, [], `${opus}:low`],
		["no effort", opus, [], opus],
		["flag overrides suffix", `${opus}:low`, ["--thinking", "high"], `${opus}:high`],
		["flag without suffix", opus, ["--thinking", "high"], `${opus}:high`],
	] as const)("records the default-role effort: %s", async (_name, model, flags, expected) => {
		expect(await overriddenDefaultRole(["--model", model, ...flags])).toBe(expected);
	});

	test.each(["@default", "default"])("prewalk %s uses the configured role before startup overrides it", async role => {
		authStorage.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated({ defaultThinkingLevel: "auto" });
		settings.setModelRole("default", "anthropic/claude-sonnet-4-6");
		const options = await buildSessionOptions(
			parseArgs(["--model", opus, "--prewalk-into", role]),
			[],
			SessionManager.inMemory(),
			modelRegistry,
			settings,
		);
		expect(options.model?.id).toBe("claude-opus-4-5");
		expect(options.prewalk?.target.id).toBe("claude-sonnet-4-6");
	});

	// Regression (#18389): `--model pi/<role>` recorded the session under `default`, so a
	// retryable error walked `fallbackChains.default` instead of the role's own chain.
	describe("role alias retry ownership", () => {
		const lead = "anthropic/claude-opus-4-5";
		const leadFallback = "anthropic/claude-sonnet-4-6";

		function roleSettings(): Settings {
			authStorage.keys.setRuntime("anthropic", "test-key");
			return Settings.isolated({
				modelRoles: { lead },
				"retry.fallbackChains": { lead: [leadFallback], default: ["anthropic/claude-haiku-4-5"] },
			});
		}

		async function retryChainOf(options: CreateAgentSessionOptions) {
			const { session } = await createAgentSession({
				...options,
				cwd: tempDir,
				agentDir: tempDir,
				authStorage,
				modelRegistry,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				const recovery = new TurnRecovery({
					model: () => session.model,
					thinkingLevel: () => undefined,
					sessionManager: session.sessionManager,
					settings: session.settings,
					modelRegistry: session.modelRegistry,
					configWarnings: [],
				} as unknown as TurnRecoveryHost);
				const keys = recovery.retryFallbackChainKeys(lead, session.model);
				return keys.flatMap(key => recovery.findRetryFallbackCandidates(key, lead).map(candidate => candidate.raw));
			} finally {
				await session.dispose();
			}
		}

		test.each([false, true])("walks the alias role's chain (--continue=%s)", async continuing => {
			const settings = roleSettings();
			const sessionManager = SessionManager.inMemory();
			if (continuing) sessionManager.appendModelChange(lead);
			const flags = continuing ? ["--continue"] : [];
			const options = await buildSessionOptions(
				parseArgs([...flags, "--model", "pi/lead"]),
				[],
				sessionManager,
				modelRegistry,
				settings,
			);
			expect(await retryChainOf({ ...options, settings })).toEqual([leadFallback]);
		});

		test("resuming with an explicit model but no role keeps the recorded role", async () => {
			// Subagent revival passes its model explicitly; it must not demote the run's role to
			// `default`, which shares the model here and would claim the retry.
			const settings = roleSettings();
			settings.setModelRole("default", lead);
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendModelChange(lead);
			sessionManager.appendModelChange(lead, "lead");
			expect(
				await retryChainOf({ model: getBundledModel("anthropic", "claude-opus-4-5"), sessionManager, settings }),
			).toEqual([leadFallback]);
		});
	});
});
