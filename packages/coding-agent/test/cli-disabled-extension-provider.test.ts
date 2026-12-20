import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { providerEntries } from "@oh-my-pi/pi-catalog/compat/providers";
import { getEnvApiKeyName, listProvidersWithEnvKey } from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { buildSessionOptions, runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import {
	type CreateAgentSessionResult,
	createAgentSession,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __resetDirsFromEnvForTests, postmortem, Snowflake, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

/**
 * Every environment variable that omp's provider and auth tables name a credential under, hidden while the file runs
 * so that only the keys a case plants exist: an ambient `OPENAI_API_KEY` would give the keyless chain entry below the
 * credentials these cases skip it for.
 */
const providerCredentialEnv = new Set<string>([
	...Object.values(providerEntries()).flatMap(entry => [
		...(entry.envVars ?? []),
		...(entry.discovery?.envVars ?? []),
	]),
	...authProviders().flatMap(policy => [
		...(policy.env && "vars" in policy.env ? policy.env.vars : []),
		...(policy.oauthTokenEnv ?? []),
	]),
	...listProvidersWithEnvKey().flatMap(provider => getEnvApiKeyName(provider) ?? []),
]);

/** A `process.exit` the test stops at, with its code. */
class ProcessExit extends Error {
	readonly code: number;
	constructor(code: number) {
		super(`process.exit(${code})`);
		this.code = code;
	}
}

const sonnet = "anthropic/claude-sonnet-4-5";
const gpt4o = "openai/gpt-4o";
const LITPROV_KEY = "LIT_KEY";
const route = {
	id: "lit-router",
	name: "Primary route",
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
};
const provider = {
	baseUrl: "https://invalid.example/v1",
	apiKey: LITPROV_KEY,
	api: "openai-completions" as const,
	models: [route],
};
const tempDir = TempDir.createSync("pi-cli-disabled-provider-");
const hiddenEnv = new Map<string, string>();

beforeAll(() => {
	for (const name of providerCredentialEnv) {
		const value = process.env[name] ?? Bun.env[name];
		if (value === undefined) continue;
		hiddenEnv.set(name, value);
		delete process.env[name];
		delete Bun.env[name];
	}
});

afterAll(() => {
	for (const [name, value] of hiddenEnv) {
		process.env[name] = value;
		Bun.env[name] = value;
	}
	tempDir.removeSync();
});

afterEach(() => {
	vi.restoreAllMocks();
});

// `--model review`, where every model of `review` is on a provider that `disabledProviders` turns off, never starts on
// another provider's model, and never sends a request to the disabled provider. The provider comes from models.yml
// (known at launch) or from an extension (registered only while the session is created, so the launch defers). With
// an entry of the role's own `retry.fallbackChains` key, the session starts on the first enabled entry with credentials
// and says so; with no chain, an empty one or no usable entry, it is refused and the refusal names the provider.
describe("--model naming a role whose provider is disabled", () => {
	/** `litprov` whose model id is the literal `lit-router:max`. */
	const literalMax = { ...provider, models: [{ ...route, id: "lit-router:max" }] };
	/** An enabled provider listing `lit-router` too, for an `altprov/*` chain entry. */
	const altprov = { ...provider, models: [{ ...route, name: "Alternate route" }] };
	/** An enabled provider whose one model has the flat id `id`, spelled like a `litprov` selector. */
	const myrouter = (id: string) => ({ ...provider, models: [{ ...route, id, name: id }] });
	const litExtension =
		(litprov: typeof provider): ExtensionFactory =>
		pi =>
			pi.registerProvider("litprov", litprov);

	/**
	 * `--model <model>` (`review` unless given) with `review = <review>`, `chains` as `retry.fallbackChains` (the
	 * `review` and `default` chains `[sonnet]` unless given), anthropic keyed and openai keyed only with `openaiKey`:
	 * `litprov` (with the literal id `lit-router:max` under `literalMax`) from models.yml or from an extension, turned
	 * off where `disabled`; `altprov`, and `myrouter` with the flat id it names, from models.yml where asked. With
	 * `spawn`, a task spawn of that model, whose parent runs on Sonnet, instead of the launch: the child session's
	 * options are supplied directly, as the task executor builds them. With `sdk`, an SDK caller's `modelPattern`
	 * instead of the launch, and the session's config warnings too. The registry reads the session's settings, as a
	 * real launch's does, unless `unbound`, as an SDK caller's registry built without them. The launch's exit and its
	 * stderr, or whether the launch deferred, the session's model (with `level`, its thinking level, the default level
	 * being `low`), its notice, and each request of one prompt over a mocked transport: a `litprov` model answers 429,
	 * and so does `rateLimitOnce` the first time. `usage` makes the usage preflight see `anthropic` depleted.
	 */
	async function launch(setup: {
		source: "yml" | "ext";
		disabled: boolean;
		review: string;
		model?: string;
		chains?: Record<string, unknown[]>;
		level?: boolean;
		spawn?: string;
		sdk?: string;
		unbound?: boolean;
		openaiKey?: boolean;
		literalMax?: boolean;
		altprov?: boolean;
		myrouter?: string;
		rateLimitOnce?: string;
		usage?: boolean;
	}) {
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		if (setup.openaiKey) auth.keys.setRuntime("openai", "test-key");
		const name = `launch-${Snowflake.next()}`;
		const dir = tempDir.join(name);
		await fs.mkdir(dir, { recursive: true });
		const modelsPath = tempDir.join(name, "models.yml");
		const litprov = setup.literalMax ? literalMax : provider;
		const providers = {
			...(setup.source === "yml" ? { litprov } : {}),
			...(setup.altprov ? { altprov } : {}),
			...(setup.myrouter ? { myrouter: myrouter(setup.myrouter) } : {}),
		};
		if (Object.keys(providers).length > 0) await Bun.write(modelsPath, Bun.YAML.stringify({ providers }));
		const settings = Settings.isolated({
			modelRoles: { review: setup.review },
			"retry.fallbackChains": setup.chains ?? { review: [sonnet], default: [sonnet] },
			"retry.enabled": true,
			"retry.maxRetries": 1,
			"retry.baseDelayMs": 1,
			...(setup.rateLimitOnce ? { "retry.rateLimitWalksChain": true } : {}),
			...(setup.usage ? { "retry.usageAwareFallback": true } : {}),
			// Below the `high` a selector asks for, so the start level shows whether the selector's effort was kept.
			...(setup.level ? { defaultThinkingLevel: "low" } : {}),
			...(setup.disabled ? { disabledProviders: ["litprov"] } : {}),
		});
		const notFound = async () => new Response("", { status: 404 });
		const registry = new ModelRegistry(
			auth,
			modelsPath,
			setup.unbound ? { fetch: notFound } : { settings, fetch: notFound },
		);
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
							modelPatternDisabledRoleChain: false,
							sessionManager: SessionManager.inMemory(),
						},
					}
				: setup.sdk
					? { options: { modelPattern: setup.sdk, sessionManager: SessionManager.inMemory() } }
					: await buildSessionOptions(
							parseArgs(["--model", setup.model ?? "review"]),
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
			if (setup.usage) {
				vi.spyOn(auth.health, "model").mockImplementation(async usageProvider => {
					const state = usageProvider === "anthropic" ? ("depleted" as const) : ("healthy" as const);
					return { state, accounts: [{ credentialId: 1, credentialType: "oauth" as const, state }] };
				});
			}
			const { session, modelFallbackMessage: notice } = await createAgentSession({
				...launched.options,
				settings,
				cwd: dir,
				agentDir: dir,
				authStorage: auth,
				modelRegistry: registry,
				disableExtensionDiscovery: true,
				extensions: setup.source === "ext" ? [litExtension(litprov)] : [],
				skills: [],
				contextFiles: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				const startModel = session.model ? `${session.model.provider}/${session.model.id}` : null;
				const startLevel = session.thinkingLevel;
				mockSchedulerWaitWithClock();
				const requests: string[] = [];
				const mock = createMockModel();
				session.agent.streamFn = (model, context, streamOptions) => {
					const target = `${model.provider}/${model.id}`;
					requests.push(target);
					const limited =
						model.provider === "litprov" ||
						(target === setup.rateLimitOnce && requests.filter(request => request === target).length === 1);
					mock.push(limited ? { throw: "429 rate_limit_error: rate limit exceeded" } : { content: ["ok"] });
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
					...(setup.level ? { startLevel } : {}),
					...(notice === undefined ? {} : { notice }),
					requests,
					...(error === undefined ? {} : { error }),
					...(setup.sdk ? { warnings: session.configWarnings } : {}),
				};
			} finally {
				await session.dispose();
			}
		} finally {
			vi.restoreAllMocks();
			auth.close();
		}
	}

	/**
	 * `omp -p hi <args>` (`--model review` unless given) through `runRootCommand`, with `review = <review>`, `chains` as
	 * `retry.fallbackChains`, anthropic keyed and openai not, and `litprov` from the agent dir's models.yml, turned off.
	 * The run's exit code (`process.exit`, or `postmortem.quit` after the answer), its stderr and stdout, the model each
	 * session it created started on (none where the launch exited first), and each request the session sent; every
	 * request answers "ok".
	 */
	async function printLaunch(setup: { review: string; chains: Record<string, string[]>; args?: string[] }) {
		const name = `print-${Snowflake.next()}`;
		const agentDir = tempDir.join(name);
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(tempDir.join(name, "models.yml"), Bun.YAML.stringify({ providers: { litprov: provider } }));
		const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
		setAgentDir(agentDir);
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		const raw = ["-p", "hi", ...(setup.args ?? ["--model", "review"])];
		const parsed = parseArgs(raw);
		// Keep startup in memory and small: no session file, extensions, skills, rules, tools or LSP.
		Object.assign(parsed, {
			noSession: true,
			noExtensions: true,
			noSkills: true,
			noRules: true,
			noTools: true,
			noLsp: true,
		});
		const stderr: string[] = [];
		const stdout: string[] = [];
		const requests: string[] = [];
		const sessions: CreateAgentSessionResult["session"][] = [];
		const started: (string | null)[] = [];
		let code: number | undefined;
		vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
			stderr.push(String(chunk));
			return true;
		});
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
			stdout.push(String(chunk));
			const done = rest.find(arg => typeof arg === "function") as ((error?: Error | null) => void) | undefined;
			done?.();
			return true;
		}) as typeof process.stdout.write);
		vi.spyOn(process, "exit").mockImplementation((exitCode?: number | string | null) => {
			throw new ProcessExit(Number(exitCode ?? 0));
		});
		vi.spyOn(postmortem, "quit").mockImplementation(async exitCode => {
			code = exitCode ?? 0;
		});
		vi.spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => {});
		try {
			await runRootCommand(parsed, raw, {
				discoverAuthStorage: async () => auth,
				settings: Settings.isolated({
					"marketplace.autoUpdate": "off",
					modelRoles: { review: setup.review },
					"retry.fallbackChains": setup.chains,
					disabledProviders: ["litprov"],
				}),
				createAgentSession: async (options = {}) => {
					const result = await createAgentSession({
						...options,
						disableExtensionDiscovery: true,
						skills: [],
						contextFiles: [],
						enableMCP: false,
						enableLsp: false,
						skipPythonPreflight: true,
					});
					sessions.push(result.session);
					const startModel = result.session.model;
					started.push(startModel ? `${startModel.provider}/${startModel.id}` : null);
					const mock = createMockModel();
					result.session.agent.streamFn = (model, context, streamOptions) => {
						requests.push(`${model.provider}/${model.id}`);
						mock.push({ content: ["ok"] });
						return mock.stream(model, context, streamOptions);
					};
					return result;
				},
			});
		} catch (thrown) {
			if (!(thrown instanceof ProcessExit)) throw thrown;
			code = thrown.code;
		} finally {
			vi.restoreAllMocks();
			for (const session of sessions) await session.dispose().catch(() => undefined);
			clearOmpExtensionCliRoots();
			auth.close();
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
			__resetDirsFromEnvForTests();
		}
		return { code, stderr: stderr.join(""), stdout: stdout.join(""), started, requests };
	}

	const refusal = (selector: string) =>
		`Provider "litprov" is disabled. Remove "litprov" from disabledProviders to use "${selector}".`;
	const served = (entry: string, chainKey: string, selector = "review") =>
		`${refusal(selector)} Using its fallback "${entry}" from retry.fallbackChains["${chainKey}"].`;
	const refused = {
		deferred: true,
		startModel: null,
		notice: refusal("review"),
		requests: [],
		error: "No model selected.",
	};

	// The role's chain serves in place of its disabled model, as it serves a role whose model is unavailable: the session
	// starts on Sonnet and says the provider is disabled and which entry stands in. Before, an extension's provider let the
	// session read `review` as a model pattern, which matched an unrelated model of another provider, and a models.yml
	// provider made the launch exit, though the role's chain names Sonnet.
	test.each([
		{ source: "ext" as const, review: "lit-router" },
		{ source: "ext" as const, review: "litprov/lit-router" },
		{ source: "yml" as const, review: "lit-router" },
		{ source: "yml" as const, review: "litprov/lit-router" },
	])(
		"$source, disabled, review = $review, with a chain: starts on the chain's entry, with the notice",
		async ({ source, review }) => {
			expect(await launch({ source, disabled: true, review })).toEqual({
				deferred: true,
				startModel: sonnet,
				notice: served(sonnet, "review"),
				requests: [sonnet],
			});
		},
	);

	// The first entry on an enabled provider with credentials starts: the disabled provider's own entry is skipped, and
	// so is openai, which has no key.
	test.each(["ext", "yml"] as const)("%s: the first enabled entry with credentials starts", async source => {
		const chains = { review: ["litprov/lit-router", gpt4o, sonnet] };
		expect(await launch({ source, disabled: true, review: "lit-router", chains })).toEqual({
			deferred: true,
			startModel: sonnet,
			notice: served(sonnet, "review"),
			requests: [sonnet],
		});
	});

	// A role with no chain of its own takes `default`'s, and the notice names the key it is written under.
	test.each(["ext", "yml"] as const)("%s, review has no chain of its own: default's chain serves", async source => {
		expect(await launch({ source, disabled: true, review: "lit-router", chains: { default: [sonnet] } })).toEqual({
			deferred: true,
			startModel: sonnet,
			notice: served(sonnet, "default"),
			requests: [sonnet],
		});
	});

	// The session records the role's disabled model, `litprov/lit-router`, as the primary its fallback stands in for, as
	// a runtime hop records the model it leaves. The runtime walk then reads the role's chain as for any hop: Sonnet
	// answers 429 once, and GPT-4o answers.
	test.each(["ext", "yml"] as const)(
		"%s, review = litprov/lit-router: a 429 from the chain's first entry moves to the next entry",
		async source => {
			const chains = { review: [sonnet, gpt4o] };
			expect(
				await launch({
					source,
					disabled: true,
					review: "litprov/lit-router",
					chains,
					openaiKey: true,
					rateLimitOnce: sonnet,
				}),
			).toEqual({
				deferred: true,
				startModel: sonnet,
				notice: served(sonnet, "review"),
				requests: [sonnet, gpt4o],
			});
		},
	);

	/** Each provider source with the role's value with a provider and without one. */
	const spellings = [
		{ source: "ext" as const, review: "litprov/lit-router" },
		{ source: "ext" as const, review: "lit-router" },
		{ source: "yml" as const, review: "litprov/lit-router" },
		{ source: "yml" as const, review: "lit-router" },
	];

	// A `provider/*` entry keeps the disabled model's id whether or not the role's value names its provider: `altprov/*`
	// serves `review` as `altprov/lit-router`. The value without a provider is the display name, `Primary route`: the
	// bare id `lit-router` would name `altprov`'s enabled model.
	test.each(spellings.map(row => (row.review === "lit-router" ? { ...row, review: "Primary route" } : row)))(
		"$source, review = $review, with an altprov/* chain: starts on altprov/lit-router",
		async ({ source, review }) => {
			expect(
				await launch({ source, disabled: true, review, altprov: true, chains: { review: ["altprov/*"] } }),
			).toEqual({
				deferred: true,
				startModel: "altprov/lit-router",
				notice: served("altprov/lit-router", "review"),
				requests: ["altprov/lit-router"],
			});
		},
	);

	// The entry inherits the thinking level the role's selector carries, as a chain entry does for a role whose model is
	// unavailable, whether or not the role's value names its provider.
	test.each(spellings)(
		"$source, review = $review, `--model review:high`: the chain's entry starts at high",
		async ({ source, review }) => {
			expect(
				await launch({
					source,
					disabled: true,
					review,
					model: "review:high",
					chains: { review: [sonnet] },
					level: true,
				}),
			).toEqual({
				deferred: true,
				startModel: sonnet,
				startLevel: ThinkingLevel.High,
				notice: served(sonnet, "review", "review:high"),
				requests: [sonnet],
			});
		},
	);

	// A model id that ends in `:max` is an id, not an effort: the entry starts at the default level. The control asks
	// for `max` through the selector and gets it.
	test("review = a literal model id ending in :max: the chain's entry starts at the default level", async () => {
		expect(
			await launch({
				source: "yml",
				disabled: true,
				review: "litprov/lit-router:max",
				literalMax: true,
				chains: { review: [sonnet] },
				level: true,
			}),
		).toEqual({
			deferred: true,
			startModel: sonnet,
			startLevel: ThinkingLevel.Low,
			notice: served(sonnet, "review"),
			requests: [sonnet],
		});
	});

	test("`--model review:max`: the chain's entry does not start at the default level (control)", async () => {
		const result = await launch({
			source: "yml",
			disabled: true,
			review: "litprov/lit-router",
			model: "review:max",
			chains: { review: [sonnet] },
			level: true,
		});
		expect(result).toMatchObject({ startModel: sonnet, requests: [sonnet] });
		expect("startLevel" in result ? result.startLevel : undefined).not.toBe(ThinkingLevel.Low);
	});

	// A usage preflight that skips the chain's first entry keeps the disabled provider first in the notice, then names
	// the model that started, then gives the preflight's reason.
	test("a depleted first entry: the notice names the disabled provider, the model started, then the usage", async () => {
		const result = await launch({
			source: "ext",
			disabled: true,
			review: "lit-router",
			chains: { review: [sonnet, gpt4o] },
			openaiKey: true,
			usage: true,
		});
		const notice = "notice" in result ? result.notice : undefined;
		expect({ ...result, notice: notice?.split("\n").slice(0, 2) }).toEqual({
			deferred: true,
			startModel: gpt4o,
			notice: [
				served(gpt4o, "review"),
				expect.stringMatching(/^Fallback: anthropic\/claude-sonnet-4-5 -> openai\/gpt-4o/),
			],
			requests: [gpt4o],
		});
	});

	// With no chain, the role is refused: the extension's case starts with no model and the refusal, and the models.yml
	// case exits at launch with it, as before. An entry on the disabled provider counts as none, however its provider is
	// spelled.
	test.each<{ name: string; chains: Record<string, string[]> }>([
		{ name: "no chain", chains: {} },
		{ name: "review: [] beside default's chain", chains: { review: [], default: [sonnet] } },
		{ name: "a chain of the disabled provider's model only", chains: { review: ["litprov/lit-router"] } },
		{ name: "a chain of the disabled provider spelled in capitals", chains: { review: ["LITPROV/lit-router"] } },
	])("refused with $name", async ({ chains }) => {
		expect({
			ext: await launch({ source: "ext", disabled: true, review: "lit-router", chains }),
			yml: await launch({ source: "yml", disabled: true, review: "lit-router", chains }),
		}).toEqual({
			ext: refused,
			yml: { exit: "buildSessionOptions exited with 1", stderr: expect.stringContaining(refusal("review")) },
		});
	});

	// A chain whose only enabled entry has no credentials is exhausted: the launch defers the role, as the entry might
	// still serve, and the session is refused with no model.
	test.each(["ext", "yml"] as const)("%s, a chain whose enabled entry has no key: refused", async source => {
		expect(
			await launch({
				source,
				disabled: true,
				review: "lit-router",
				chains: { review: ["litprov/lit-router", gpt4o] },
			}),
		).toEqual(refused);
	});

	// The role's own key governs: `[]` under the role stops it, though a key for the role's disabled model names Sonnet.
	test.each(["litprov/lit-router", "lit-router"])(
		"refused with review: [] beside a key for its disabled model, review = %s",
		async review => {
			const chains = { review: [], "litprov/lit-router": [sonnet] };
			expect({
				ext: await launch({ source: "ext", disabled: true, review, chains }),
				yml: await launch({ source: "yml", disabled: true, review, chains }),
			}).toEqual({
				ext: refused,
				yml: { exit: "buildSessionOptions exited with 1", stderr: expect.stringContaining(refusal("review")) },
			});
		},
	);

	// An entry on the disabled provider never stands in, even where an enabled provider's flat id is spelled the same:
	// `myrouter` lists `litprov/lit-other`, and the chain's other entry has no key, so the role is refused.
	test.each(["ext", "yml"] as const)(
		"%s, a disabled entry spelled like another provider's flat id: refused",
		async source => {
			const chains = { review: ["litprov/lit-other", gpt4o] };
			expect(
				await launch({ source, disabled: true, review: "lit-router", myrouter: "litprov/lit-other", chains }),
			).toEqual(refused);
		},
	);

	// The restore never reaches the recorded primary's disabled provider, whether the registry reads the session's
	// settings or, as an SDK caller may build it, not: the guard reads the recorded primary's provider before resolving a
	// replacement model, so that resolution cannot rebind it to `myrouter`'s flat id `litprov/lit-router` either. The role
	// names the model by its display name, so it is the disabled model, not `myrouter`'s, that the role resolves to.
	test.each([
		{ registry: "reads the session's settings", unbound: false },
		{ registry: "does not read the session's settings", unbound: true },
	])(
		"the disabled primary is neither restored nor rebound to another provider's flat id; the registry $registry",
		async ({ unbound }) => {
			expect(
				await launch({
					source: "yml",
					disabled: true,
					review: "Primary route",
					myrouter: "litprov/lit-router",
					unbound,
				}),
			).toEqual({
				deferred: true,
				startModel: sonnet,
				notice: served(sonnet, "review"),
				requests: [sonnet],
			});
		},
	);

	// An SDK caller may build its registry without the session's settings, so that registry still enables `litprov`.
	// The session's settings decide: the first prompt does not restore the disabled primary.
	test.each(["ext", "yml"] as const)(
		"%s, a registry without the session's settings: the disabled primary is not restored",
		async source => {
			expect(await launch({ source, disabled: true, review: "litprov/lit-router", unbound: true })).toEqual({
				deferred: true,
				startModel: sonnet,
				notice: served(sonnet, "review"),
				requests: [sonnet],
			});
		},
	);

	// Non-interactive: `-p` with the same role. The launch defers it, as its chain names an enabled provider; the session
	// starts with no model, and the run exits 1 with the refusal on stderr, without a request or an answer.
	test("-p, a chain whose enabled entry has no key: exits 1 with the refusal, without a request", async () => {
		expect(await printLaunch({ review: "lit-router", chains: { review: ["litprov/lit-router", gpt4o] } })).toEqual({
			code: 1,
			stderr: expect.stringContaining(refusal("review")),
			stdout: "",
			started: [null],
			requests: [],
		});
	});

	// Control: the same `-p` launch with a usable chain answers on the chain's entry, and stderr carries its notice.
	test("-p, with a usable chain: answers on the chain's entry (control)", async () => {
		expect(await printLaunch({ review: "lit-router", chains: { review: [sonnet], default: [sonnet] } })).toEqual({
			code: 0,
			stderr: expect.stringContaining(served(sonnet, "review")),
			stdout: expect.stringContaining("ok"),
			started: [sonnet],
			requests: [sonnet],
		});
	});

	// A `--models` scope stays closed: `--models @review`, whose models are all on the disabled provider, does not start
	// on the role's chain. The run exits 1 without a request, as before.
	test("-p --models @review: the scope stays closed and the run exits 1 without a request", async () => {
		expect(
			await printLaunch({ review: "lit-router", chains: { review: [sonnet] }, args: ["--models", "@review"] }),
		).toEqual({
			code: 1,
			stderr: expect.stringContaining('Provider "litprov" is disabled'),
			stdout: "",
			started: [null],
			requests: [],
		});
	});

	// Control: a direct pin of the disabled model is refused whatever its chain says, as before: the models.yml case
	// exits at launch, and the extension's case starts with no model and the refusal.
	test("`--model litprov/lit-router`, with a chain under its own key: refused (control)", async () => {
		const pin = "litprov/lit-router";
		const chains = { [pin]: [sonnet], default: [sonnet] };
		expect({
			ext: await launch({ source: "ext", disabled: true, review: "lit-router", model: pin, chains }),
			yml: await launch({ source: "yml", disabled: true, review: "lit-router", model: pin, chains }),
		}).toEqual({
			ext: { ...refused, notice: refusal(pin) },
			yml: { exit: "buildSessionOptions exited with 1", stderr: expect.stringContaining(refusal(pin)) },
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

	// Control: a role that also names an enabled model starts on that one when its other provider is disabled, with no
	// notice. The launch defers it either way: the extension's model is not registered yet, and models.yml's enabled
	// model is the role's second pattern, which an extension could still precede.
	test.each(["ext", "yml"] as const)(
		"%s, disabled, beside an enabled model in the role: the session starts on that model (control)",
		async source => {
			expect(await launch({ source, disabled: true, review: "lit-router,claude-sonnet-4-5" })).toEqual({
				deferred: true,
				startModel: sonnet,
				requests: [sonnet],
			});
		},
	);

	// A task spawn runs on its parent's model when the model it names is on the disabled provider, and its notice names
	// the provider. That holds when the task names the role `review` too: the role's chain serves only an explicit role
	// selection.
	test.each([
		{ source: "ext" as const, spawn: "lit-router" },
		{ source: "ext" as const, spawn: "review" },
		{ source: "yml" as const, spawn: "review" },
	])(
		"$source, a task spawn of $spawn: its parent's model, with a notice naming the provider",
		async ({ source, spawn }) => {
			expect(await launch({ source, disabled: true, review: "lit-router", spawn })).toEqual({
				deferred: true,
				startModel: sonnet,
				notice: `${refusal(spawn).replace(/\.$/, "")}. Using parent model ${sonnet}`,
				requests: [sonnet],
			});
		},
	);

	// A non-string entry in the role's chain is skipped, and the chain validation reports it, as on main; it does not
	// stop the session from being created. An SDK caller's `@review` then starts on the chain's next entry.
	test.each(["ext", "yml"] as const)(
		"%s, SDK @review with a non-string chain entry: skipped and reported",
		async source => {
			expect(
				await launch({
					source,
					disabled: true,
					review: "lit-router",
					sdk: "@review",
					chains: { review: [null, sonnet] },
				}),
			).toEqual({
				deferred: true,
				startModel: sonnet,
				notice: served(sonnet, "review", "@review"),
				requests: [sonnet],
				warnings: expect.arrayContaining(["Fallback chain for role 'review' contains a non-string selector."]),
			});
		},
	);
});

// A session with no disabled provider walks its chains as before: these walks reach the chain's last entry on the first
// prompt, and on the next, a day later, each walk moves on from there. `default` names its model without a provider.
describe("walks in a session with no disabled provider", () => {
	const alt = "altprov/alt-model";
	const ALTPROV_KEY = "ALT_KEY";
	const altprov = { ...provider, apiKey: ALTPROV_KEY, models: [{ ...route, id: "alt-model", name: "alt-model" }] };

	/**
	 * No `--model`, `default = claude-sonnet-4-5`, `chains` as `default`'s chain, anthropic and openai keyed, `altprov`
	 * from models.yml, `retry.fallbackRevertPolicy: never`; two prompts a day apart. On the first, Sonnet and `first`
	 * answer 429; on the second, `answer` decides. `between` runs before the second. Each prompt's requests and the
	 * session's model after it.
	 */
	async function walk(setup: {
		chain: string[];
		first: string;
		answer: (model: string) => "ok" | "429";
		usage?: boolean;
		between?: (ctx: { auth: ReturnType<typeof createInMemoryAuthStorage>; depleted: Set<string> }) => void;
	}) {
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		auth.keys.setRuntime("openai", "test-key");
		const name = `walk-${Snowflake.next()}`;
		const dir = tempDir.join(name);
		await fs.mkdir(dir, { recursive: true });
		const modelsPath = tempDir.join(name, "models.yml");
		await Bun.write(modelsPath, Bun.YAML.stringify({ providers: { altprov } }));
		const settings = Settings.isolated({
			modelRoles: { default: "claude-sonnet-4-5" },
			"retry.fallbackChains": { default: setup.chain },
			"retry.enabled": true,
			"retry.maxRetries": 1,
			"retry.baseDelayMs": 1,
			"retry.rateLimitWalksChain": true,
			"retry.fallbackRevertPolicy": "never",
			...(setup.usage ? { "retry.usageAwareFallback": true } : {}),
		});
		const registry = new ModelRegistry(auth, modelsPath, {
			settings,
			fetch: async () => new Response("", { status: 404 }),
		});
		const depleted = new Set<string>();
		try {
			const options = await buildSessionOptions(parseArgs([]), [], SessionManager.inMemory(), registry, settings);
			vi.spyOn(auth.health, "model").mockImplementation(async usageProvider => {
				const state = depleted.has(usageProvider) ? ("depleted" as const) : ("healthy" as const);
				return { state, accounts: [{ credentialId: 1, credentialType: "oauth" as const, state }] };
			});
			const { session } = await createAgentSession({
				...options,
				settings,
				cwd: dir,
				agentDir: dir,
				authStorage: auth,
				modelRegistry: registry,
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				contextFiles: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				let now = Date.now();
				vi.spyOn(Date, "now").mockImplementation(() => now);
				mockSchedulerWaitWithClock();
				const perPrompt: string[][] = [];
				const modelAfter: (string | null)[] = [];
				const errors: string[] = [];
				const mock = createMockModel();
				let promptIndex = 0;
				session.agent.streamFn = (model, context, streamOptions) => {
					const id = `${model.provider}/${model.id}`;
					perPrompt.at(-1)?.push(id);
					const answer =
						promptIndex === 0 ? (id === sonnet || id === setup.first ? "429" : "ok") : setup.answer(id);
					mock.push(
						answer === "429" ? { throw: "429 rate_limit_error: rate limit exceeded" } : { content: ["ok"] },
					);
					return mock.stream(model, context, streamOptions);
				};
				for (let index = 0; index < 2; index += 1) {
					promptIndex = index;
					if (index > 0) {
						setup.between?.({ auth, depleted });
						now += 24 * 60 * 60 * 1000;
					}
					perPrompt.push([]);
					try {
						await session.prompt(`hi ${index}`);
						await session.waitForIdle();
					} catch (thrown) {
						errors.push(
							`p${index}: ${(thrown instanceof Error ? thrown.message : String(thrown)).split("\n")[0]}`,
						);
					}
					modelAfter.push(session.model ? `${session.model.provider}/${session.model.id}` : null);
				}
				return { perPrompt, modelAfter, ...(errors.length > 0 ? { errors } : {}) };
			} finally {
				await session.dispose();
			}
		} finally {
			vi.restoreAllMocks();
			auth.close();
		}
	}

	// The error walk: from the chain's last entry, which answers 429, back to GPT-4o.
	test("an error walk from the chain's last entry", async () => {
		const result = await walk({ chain: [gpt4o, alt], first: gpt4o, answer: model => (model === alt ? "429" : "ok") });
		expect(result).toEqual({
			perPrompt: [
				[sonnet, gpt4o, alt],
				[alt, gpt4o],
			],
			modelAfter: [alt, gpt4o],
		});
	});

	// The usage walk: the chain's last entry is depleted at the second prompt's start, so GPT-4o serves it.
	test("a usage walk from the chain's last entry", async () => {
		const result = await walk({
			chain: [gpt4o, alt],
			first: gpt4o,
			answer: () => "ok",
			usage: true,
			between: ({ depleted }) => depleted.add("altprov"),
		});
		expect(result).toEqual({ perPrompt: [[sonnet, gpt4o, alt], [gpt4o]], modelAfter: [alt, gpt4o] });
	});

	// The missing-credential walk: openai's key is gone at the second prompt's start, so the chain's first entry serves.
	test("a missing-credential walk from the chain's last entry", async () => {
		const result = await walk({
			chain: [alt, gpt4o],
			first: alt,
			answer: () => "ok",
			between: ({ auth }) => auth.keys.removeRuntime("openai"),
		});
		expect(result).toEqual({ perPrompt: [[sonnet, alt, gpt4o], [alt]], modelAfter: [gpt4o, alt] });
	});
});
