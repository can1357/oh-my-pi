import { afterAll, afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

// `--model review`, where `review` names a model of a provider that `disabledProviders` turns off, fails clearly and
// names that provider, whether the provider comes from models.yml (known at launch, so the launch exits) or from an
// extension (registered only while the session is created, so the launch defers and the session starts with no model
// and that diagnostic). It never starts on another provider's model.
describe("--model naming a role whose provider is disabled", () => {
	const sonnet = "anthropic/claude-sonnet-4-5";
	const LITPROV_KEY = "LIT_KEY";
	const provider = {
		baseUrl: "https://invalid.example/v1",
		apiKey: LITPROV_KEY,
		api: "openai-completions" as const,
		models: [
			{
				id: "lit-router",
				name: "lit-router",
				reasoning: false,
				input: ["text" as const],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			},
		],
	};
	const litExtension: ExtensionFactory = pi => pi.registerProvider("litprov", provider);
	const tempDir = TempDir.createSync("pi-cli-disabled-provider-");

	afterAll(() => {
		tempDir.removeSync();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * `--model review` with `review = <review>`, the `review` and `default` chains `[sonnet]`, anthropic keyed: `litprov`
	 * from models.yml or from an extension, turned off where `disabled`; with `spawn`, a task spawn of that model, whose
	 * parent runs on Sonnet, instead of the launch. The launch's exit and its stderr, or the session's model, its notice,
	 * and each request of one prompt whose `litprov` model answers 429.
	 */
	async function launch(setup: { source: "yml" | "ext"; disabled: boolean; review: string; spawn?: string }) {
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		const name = `launch-${Snowflake.next()}`;
		const dir = tempDir.join(name);
		await fs.mkdir(dir, { recursive: true });
		const modelsPath = tempDir.join(name, "models.yml");
		if (setup.source === "yml") await Bun.write(modelsPath, Bun.YAML.stringify({ providers: { litprov: provider } }));
		const registry = new ModelRegistry(auth, modelsPath, { fetch: async () => new Response("", { status: 404 }) });
		const settings = Settings.isolated({
			modelRoles: { review: setup.review },
			"retry.fallbackChains": { review: [sonnet], default: [sonnet] },
			"retry.enabled": true,
			"retry.maxRetries": 1,
			"retry.baseDelayMs": 1,
			...(setup.disabled ? { disabledProviders: ["litprov"] } : {}),
		});
		const stderr: string[] = [];
		try {
			vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
				throw new Error(`buildSessionOptions exited with ${code}`);
			});
			vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
				stderr.push(String(chunk));
				return true;
			});
			const launched = setup.spawn
				? {
						options: {
							modelPattern: setup.spawn,
							modelPatternParentFallback: sonnet,
							sessionManager: SessionManager.inMemory(),
						},
					}
				: await buildSessionOptions(
						parseArgs(["--model", "review"]),
						[],
						SessionManager.inMemory(),
						registry,
						settings,
					).then(
						options => ({ options }),
						(error: unknown) => ({ exit: error instanceof Error ? error.message : String(error) }),
					);
			vi.restoreAllMocks();
			if ("exit" in launched) return { exit: launched.exit, stderr: stderr.join("") };
			const { session, modelFallbackMessage: notice } = await createAgentSession({
				...launched.options,
				settings,
				cwd: dir,
				agentDir: dir,
				authStorage: auth,
				modelRegistry: registry,
				disableExtensionDiscovery: true,
				extensions: setup.source === "ext" ? [litExtension] : [],
				skills: [],
				contextFiles: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				const startModel = session.model ? `${session.model.provider}/${session.model.id}` : null;
				mockSchedulerWaitWithClock();
				const requests: string[] = [];
				const mock = createMockModel();
				session.agent.streamFn = (model, context, streamOptions) => {
					requests.push(`${model.provider}/${model.id}`);
					mock.push(
						model.provider === "litprov"
							? { throw: "429 rate_limit_error: rate limit exceeded" }
							: { content: ["ok"] },
					);
					return mock.stream(model, context, streamOptions);
				};
				let error: string | undefined;
				try {
					await session.prompt("hi");
					await session.waitForIdle();
				} catch (thrown) {
					error = (thrown instanceof Error ? thrown.message : String(thrown)).split("\n")[0];
				}
				return {
					deferred: launched.options.model === undefined,
					startModel,
					...(notice === undefined ? {} : { notice }),
					requests,
					...(error === undefined ? {} : { error }),
				};
			} finally {
				await session.dispose();
			}
		} finally {
			vi.restoreAllMocks();
			auth.close();
		}
	}

	const refusal = (selector: string) =>
		`Provider "litprov" is disabled. Remove "litprov" from disabledProviders to use "${selector}"`;

	// The extension registers `litprov` only while the session is created, so the launch defers `review`. The session
	// then finds the role's only model on a disabled provider: it starts with no model and that diagnostic, so its
	// prompt runs nowhere, though the role and `default` chains name Sonnet. It read `review` as a model pattern instead,
	// which matched an unrelated model of another provider, and failed on that provider's missing key.
	test.each(["lit-router", "litprov/lit-router"])(
		"an extension's provider, disabled, review = %s: no model, and a notice naming the provider",
		async review => {
			expect(await launch({ source: "ext", disabled: true, review })).toEqual({
				deferred: true,
				startModel: null,
				notice: `${refusal("review")}.`,
				requests: [],
				error: "No model selected.",
			});
		},
	);

	// Control: models.yml lists `litprov` at launch, so the launch exits with the same diagnostic.
	test("models.yml's provider, disabled: the launch exits, naming the provider (control)", async () => {
		expect(await launch({ source: "yml", disabled: true, review: "lit-router" })).toEqual({
			exit: "buildSessionOptions exited with 1",
			stderr: expect.stringContaining(`${refusal("review")}.`),
		});
	});

	// Control: enabled, the extension's provider serves the role, and Sonnet serves it after a 429. Both chains name
	// Sonnet, so this control does not depend on which one the deferred session reads.
	test("an extension's provider, enabled: the session starts on it and a chain serves it after a 429 (control)", async () => {
		expect(await launch({ source: "ext", disabled: false, review: "lit-router" })).toEqual({
			deferred: true,
			startModel: "litprov/lit-router",
			requests: ["litprov/lit-router", sonnet],
		});
	});

	// Control: a role that also names an enabled model starts on that one when its other provider is disabled.
	test("an extension's provider, disabled, beside an enabled model in the role: the session starts on that model (control)", async () => {
		expect(await launch({ source: "ext", disabled: true, review: "lit-router,claude-sonnet-4-5" })).toEqual({
			deferred: true,
			startModel: sonnet,
			requests: [sonnet],
		});
	});

	// A task spawn of the disabled provider's model reaches the same selection with no launch to refuse it: it still runs
	// on its parent's model, and its notice names the provider.
	test("a task spawn of the extension's disabled model: its parent's model, with a notice naming the provider", async () => {
		expect(await launch({ source: "ext", disabled: true, review: "lit-router", spawn: "lit-router" })).toEqual({
			deferred: true,
			startModel: sonnet,
			notice: `${refusal("lit-router")}. Using parent model ${sonnet}`,
			requests: [sonnet],
		});
	});
});
