import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { providerEntries } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getEnvApiKey, getEnvApiKeyName, listProvidersWithEnvKey } from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelString, parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions, resolveScopedModels } from "@oh-my-pi/pi-coding-agent/main";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { executorOptions } from "./helpers/ucodingagen9";

/**
 * Every environment variable that omp's provider and auth tables name a credential under: each catalog provider's
 * `env` (and its discovery's), each auth policy's `env` variables and its OAuth bearer variables, and the single
 * variable behind each env-key fallback. A name-suffix filter would miss `AWS_BEARER_TOKEN_BEDROCK`. The auth env hooks
 * (`anthropic-foundry`, `aws-bedrock`, `google-vertex-adc`) compute a credential in code, from variables no table names
 * and from files such as `~/.aws/credentials`, so no list of names can hide them. No case here depends on those
 * providers' ambient credentials: the one case that uses Anthropic plants its own key.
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

/**
 * Planted at module load and removed after the file, so the fixture check below fails wherever the fixture stops
 * hiding a table-named variable, whether or not the environment holds one. An ambient value is left as it is.
 */
const plantedCredentialEnv = "KILO_API_KEY";
if (!providerCredentialEnv.has(plantedCredentialEnv)) throw new Error(`${plantedCredentialEnv} is not table-named`);
const plantsCredential = process.env[plantedCredentialEnv] === undefined && Bun.env[plantedCredentialEnv] === undefined;
if (plantsCredential) {
	process.env[plantedCredentialEnv] = "planted-fixture-value";
	Bun.env[plantedCredentialEnv] = "planted-fixture-value";
}

// `openai/gpt-4o-search-preview` names openai, whose catalog lacks that id, while keyless aggregators (kilo, nanogpt)
// list a flat id spelled exactly that. With openai keyed, the session must not start on an aggregator's copy it has no
// key for: the selector's own `retry.fallbackChains` entry serves, with a notice, and only an empty or unusable chain
// stops, naming the copy it refused.
describe("--model provider/id whose only match is a keyless aggregator's flat id", () => {
	const requested = "openai/gpt-4o-search-preview";
	const gpt4o = "openai/gpt-4o";
	const gpt4oMini = "openai/gpt-4o-mini";
	const tempDir = TempDir.createSync("pi-cli-keyless-copy-");
	// Only the credentials each case plants exist. An ambient `KILO_API_KEY` or `OPENROUTER_API_KEY` in the environment
	// would give an aggregator the credentials these cases refuse it for, and the session would start on its copy.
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
		if (plantsCredential) {
			delete process.env[plantedCredentialEnv];
			delete Bun.env[plantedCredentialEnv];
		}
		tempDir.removeSync();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * A real launch (`buildSessionOptions`, then `createAgentSession`) with `--model <model>` (none where `model` is
	 * undefined), `openai` keyed (unless `openaiKeyless`), plus the providers in `keyed`, `config` in the settings, the
	 * flags in `args` and the `modelsYml` file; with `scoped`, `--models` resolves through `resolveScopedModels`, as
	 * `main` runs it. Then one prompt, where `failing` answers 429. The launch's exit, or where the session starts (with
	 * `level`, at what level), its notice, each request and the prompt's error.
	 */
	async function launch(
		model: string | undefined,
		config: Record<string, unknown> = {},
		setup: {
			keyed?: string[];
			openaiKeyless?: boolean;
			failing?: string;
			level?: boolean;
			openaiLists?: string[];
			/** A provider's model listing: requests under `baseUrl` answer with `ids`. */
			listing?: { baseUrl: string; ids: string[] };
			args?: string[];
			scoped?: boolean;
			modelsYml?: string;
			/** Registers providers on the registry before the launch. */
			register?: (registry: ModelRegistry) => void;
		} = {},
	) {
		const auth = createInMemoryAuthStorage();
		const keyed = [...(setup.openaiKeyless ? [] : ["openai"]), ...(setup.keyed ?? [])];
		for (const provider of keyed) auth.keys.setRuntime(provider, "test-key");
		const name = `launch-${Snowflake.next()}`;
		const dir = tempDir.join(name);
		await fs.mkdir(dir, { recursive: true });
		if (setup.modelsYml) await Bun.write(tempDir.join(name, "models.yml"), setup.modelsYml);
		// openai's model listing answers only where `openaiLists` names ids; every other discovery request fails.
		const registry = new ModelRegistry(auth, tempDir.join(name, "models.yml"), {
			fetch: async input => {
				const url = input instanceof Request ? input.url : String(input);
				if (setup.openaiLists && url.startsWith("https://api.openai.com/") && url.includes("/models")) {
					return Response.json({
						object: "list",
						data: setup.openaiLists.map(id => ({ id, object: "model", owned_by: "openai" })),
					});
				}
				if (setup.listing && url.startsWith(setup.listing.baseUrl) && url.includes("/models")) {
					return Response.json({
						object: "list",
						data: setup.listing.ids.map(id => ({ id, object: "model", owned_by: "planted" })),
					});
				}
				return new Response("", { status: 404 });
			},
		});
		setup.register?.(registry);
		const settings = Settings.isolated({
			"retry.enabled": true,
			"retry.maxRetries": 1,
			"retry.baseDelayMs": 1,
			...config,
		});
		try {
			vi.spyOn(process, "exit").mockImplementation((code?: number | string | null) => {
				throw new Error(`buildSessionOptions exited with ${code}`);
			});
			vi.spyOn(process.stderr, "write").mockImplementation(() => true);
			const parsed = parseArgs([...(setup.args ?? []), ...(model === undefined ? [] : ["--model", model])]);
			const scopedModels = setup.scoped ? await resolveScopedModels(parsed, registry, settings) : [];
			const launched = await buildSessionOptions(
				parsed,
				scopedModels,
				SessionManager.inMemory(),
				registry,
				settings,
			).then(
				options => ({ options }),
				(error: unknown) => ({ exit: error instanceof Error ? error.message : String(error) }),
			);
			vi.restoreAllMocks();
			if ("exit" in launched) return { exit: launched.exit };
			const { session, modelFallbackMessage: notice } = await createAgentSession({
				...launched.options,
				settings,
				cwd: dir,
				agentDir: dir,
				authStorage: auth,
				modelRegistry: registry,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				enableMCP: false,
				enableLsp: false,
			});
			try {
				const start = session.model ? formatModelString(session.model) : null;
				mockSchedulerWaitWithClock();
				const requests: string[] = [];
				const mock = createMockModel();
				session.agent.streamFn = (target, context, streamOptions) => {
					const selector = formatModelString(target);
					requests.push(selector);
					mock.push(
						selector === setup.failing
							? { throw: "429 rate_limit_error: rate limit exceeded" }
							: { content: ["ok"] },
					);
					return mock.stream(target, context, streamOptions);
				};
				let error: string | undefined;
				try {
					await session.prompt("hi");
					await session.waitForIdle();
				} catch (thrown) {
					error = (thrown instanceof Error ? thrown.message : String(thrown)).split("\n")[0];
				}
				return {
					start,
					...(setup.level ? { startLevel: session.thinkingLevel } : {}),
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

	/** The aggregator copy a catalog-wide match of the selector finds, which every refusal names. */
	const copy = (() => {
		const auth = createInMemoryAuthStorage();
		const registry = new ModelRegistry(auth, tempDir.join("catalog", "models.yml"));
		const match = parseModelPattern(requested, registry.getAll()).model;
		auth.close();
		if (!match || match.provider === "openai") throw new Error(`Expected an aggregator copy of ${requested}`);
		return match;
	})();
	const copySelector = formatModelString(copy);
	/** What the same id with no provider matches across the catalog, before and after this change alike. */
	const bareMatch = (() => {
		const auth = createInMemoryAuthStorage();
		const registry = new ModelRegistry(auth, tempDir.join("catalog-bare", "models.yml"));
		const match = parseModelPattern("gpt-4o-search-preview", registry.getAll()).model;
		auth.close();
		if (!match) throw new Error("Expected a catalog match for gpt-4o-search-preview");
		return match;
	})();
	// Each notice states the real cause first: the provider the selector names does not list the id. Only then the copy
	// that matched, and its missing key.
	const reason = (named = "openai", copyOf = copySelector, copyProvider = copy.provider) =>
		`${named} does not list it, and ${copyOf} matched but ${copyProvider} has no credentials`;
	const refusal = `Model "${requested}" not found: ${reason()} (to use that copy, add ${copy.provider}'s credentials and select it by that name)`;
	const served = (entry: string, chainKey: string, selector = requested) =>
		`Model "${selector}" not started: ${reason()}; using its fallback "${entry}" from retry.fallbackChains["${chainKey}"]`;

	test("no chain: no model, and a notice naming the refused copy", async () => {
		expect(await launch(requested)).toEqual({
			start: null,
			notice: refusal,
			requests: [],
			error: "No model selected.",
		});
	});

	// The entry is the selector's fallback: when it answers 429, the session moves on to the next entry of that chain.
	test("its own chain: starts on the first entry, says so, and walks that chain", async () => {
		const launched = await launch(
			requested,
			{ "retry.fallbackChains": { [requested]: [gpt4o, gpt4oMini] } },
			{ failing: gpt4o },
		);
		expect(launched).toEqual({
			start: gpt4o,
			notice: served(gpt4o, requested),
			requests: [gpt4o, gpt4oMini],
		});
	});

	test("an openai/* chain serves it the same way", async () => {
		expect(await launch(requested, { "retry.fallbackChains": { "openai/*": [gpt4o] } })).toEqual({
			start: gpt4o,
			notice: served(gpt4o, "openai/*"),
			requests: [gpt4o],
		});
	});

	test("the default chain serves it the same way, with the notice", async () => {
		expect(await launch(requested, { "retry.fallbackChains": { default: [gpt4o] } })).toEqual({
			start: gpt4o,
			notice: served(gpt4o, "default"),
			requests: [gpt4o],
		});
	});

	// The entry, a model with reasoning efforts, takes the selector's `:high`, as a runtime fallback entry does.
	test("a thinking suffix: the chain serves at that level", async () => {
		const gpt5 = "openai/gpt-5";
		const config = { "retry.fallbackChains": { [requested]: [gpt5] } };
		expect(await launch(`${requested}:high`, config, { level: true })).toEqual({
			start: gpt5,
			startLevel: Effort.High,
			notice: served(gpt5, requested, `${requested}:high`),
			requests: [gpt5],
		});
	});

	test("a role whose only model is the selector: its chain serves, with the notice", async () => {
		expect(
			await launch("@review", { modelRoles: { review: requested }, "retry.fallbackChains": { review: [gpt4o] } }),
		).toEqual({
			start: gpt4o,
			notice: served(gpt4o, "review"),
			requests: [gpt4o],
		});
	});

	test.each([
		{ name: "an empty chain", chain: [] as string[] },
		{ name: "a chain whose entries name no usable model", chain: ["openai/gpt-planted-unserved-9"] },
	])("$name: no model, and a notice naming the refused copy", async ({ chain }) => {
		expect(await launch(requested, { "retry.fallbackChains": { [requested]: chain } })).toEqual({
			start: null,
			notice: refusal,
			requests: [],
			error: "No model selected.",
		});
	});

	// Controls: openai's own listing carries the id, a copy the session holds a key for, a selector that names no
	// provider, and the aggregator's own id. openai's discovery drops `-search-preview` ids, so the listing control
	// uses `gpt-audio`, which openai's bundled list also lacks and kilo also lists as a flat `openai/gpt-audio`.
	test("openai's own listing carries the id: it starts there (control)", async () => {
		const audio = "openai/gpt-audio";
		expect(await launch(audio, {}, { openaiLists: ["gpt-4o", "gpt-audio"] })).toEqual({
			start: audio,
			requests: [audio],
		});
	});

	test("a keyed aggregator still serves its copy (control)", async () => {
		expect(await launch(requested, {}, { keyed: [copy.provider] })).toEqual({
			start: copySelector,
			requests: [copySelector],
		});
	});

	test("a selector that names no provider is unchanged (control)", async () => {
		const bare = formatModelString(bareMatch);
		expect(await launch("gpt-4o-search-preview")).toEqual({
			start: bare,
			requests: [],
			error: `No API key found for ${bareMatch.provider}.`,
		});
	});

	test("the aggregator's own id still selects its copy (control)", async () => {
		expect(await launch(copySelector)).toEqual({
			start: copySelector,
			requests: [],
			error: `No API key found for ${copy.provider}.`,
		});
	});

	// The provider as typed may differ in case from the registry's id. The chain is read under the registry's spelling,
	// as runtime fallback reads it; the notice keeps the spelling the user typed.
	test.each([
		{ name: "an openai/* chain", chainKey: "openai/*" },
		{ name: "an openai/<id> chain", chainKey: requested },
	])("OpenAI/<id> with $name serves that chain", async ({ chainKey }) => {
		const typed = "OpenAI/gpt-4o-search-preview";
		expect(await launch(typed, { "retry.fallbackChains": { [chainKey]: [gpt4o] } })).toEqual({
			start: gpt4o,
			notice: served(gpt4o, chainKey, typed),
			requests: [gpt4o],
		});
	});

	// A models.yml provider whose id has capitals (`Meta-Llama`), keyed, is the provider `meta-llama/...` names: kilo's
	// flat `meta-llama/llama-3-70b-instruct` is refused for it, as for `openai`. The notice names the provider as the
	// registry spells it, and the selector as typed.
	test("a keyed models.yml Meta-Llama typed in lower case: kilo's copy is refused and the chain serves", async () => {
		const metaLlama = [
			"providers:",
			"  Meta-Llama:",
			"    baseUrl: https://meta-llama.invalid/v1",
			"    apiKey: META_LLAMA_API_KEY",
			"    api: openai-completions",
			"    models:",
			"      - id: llama-planted-other",
			"",
		].join("\n");
		const selector = "meta-llama/llama-3-70b-instruct";
		expect(
			await launch(selector, { "retry.fallbackChains": { default: [gpt4o] } }, { modelsYml: metaLlama }),
		).toEqual({
			start: gpt4o,
			notice: `Model "${selector}" not started: ${reason("Meta-Llama", `kilo/${selector}`, "kilo")}; using its fallback "${gpt4o}" from retry.fallbackChains["default"]`,
			requests: [gpt4o],
		});
	});

	// A comma list of selectors resolves as it did before this change: the first selector that names a model the
	// session may start on wins, so a later selector the user listed serves where an earlier one matches only a
	// keyless copy. In each of these four chain setups the list starts on the listed `openai/gpt-4o`, before this
	// change and with it.
	const listChains = [
		{ name: "no chain", config: {} as Record<string, unknown> },
		{
			name: "a default chain under modelRoles.default",
			config: { modelRoles: { default: gpt4oMini }, "retry.fallbackChains": { default: ["openai/gpt-5"] } },
		},
		{ name: "the selector's own chain", config: { "retry.fallbackChains": { [requested]: ["openai/gpt-5"] } } },
		{ name: "an openai/* chain", config: { "retry.fallbackChains": { "openai/*": [gpt4oMini] } } },
	];
	test.each(listChains)("a list whose first selector is refused starts on the next one: $name", async ({ config }) => {
		expect(await launch(`${requested},${gpt4o}`, config)).toEqual({ start: gpt4o, requests: [gpt4o] });
	});

	// Every selector of the list refused: the list resolves as before this change too, so the session starts on the
	// first copy and the prompt fails on its missing key, with no refusal notice.
	test("a list of two refused selectors starts on the first copy, as before", async () => {
		const config = { "retry.fallbackChains": { [requested]: [gpt4o] } };
		expect(await launch(`openai/gpt-audio,${requested}`, config)).toEqual({
			start: "openrouter/openai/gpt-audio",
			requests: [],
			error: "No API key found for openrouter.",
		});
	});

	// `--models a,b` reaches the session as a list too, split by the flag parser into separate entries, with no
	// `--model`, as `main` runs it (`resolveScopedModels`). Every selector refused: the session starts on the first
	// copy, as before this change, and the missing-key walk at the first prompt goes on from that copy's own selector.
	test.each(listChains)("--models with two refused selectors resolves as before: $name", async ({ config }) => {
		const listed = await launch(undefined, config, {
			args: ["--models", `openai/gpt-audio,${requested}`],
			scoped: true,
		});
		const defaultRole = "modelRoles" in config;
		expect(listed).toEqual({
			start: "openrouter/openai/gpt-audio",
			requests: defaultRole ? [gpt4oMini] : [],
			...(defaultRole ? {} : { error: "No API key found for openrouter." }),
		});
	});

	// Control: `--models` with one selector is a single selector, refused, and its chain serves.
	test("--models with one refused selector serves its chain (control)", async () => {
		const config = { "retry.fallbackChains": { [requested]: [gpt4o] } };
		expect(await launch(undefined, config, { args: ["--models", requested], scoped: true })).toEqual({
			start: gpt4o,
			notice: served(gpt4o, requested),
			requests: [gpt4o],
		});
	});

	// A list that names a role resolves as before this change too: the refusal applies to one selector or one role.
	// Beside a selector on a provider whose catalog has not loaded yet, `@review` resolves at launch to Kilo's copy,
	// the session does not load that catalog, and the prompt fails on Kilo's missing key, as before.
	test("a list naming @review beside a provider not loaded yet starts on the role's copy, as before", async () => {
		const coldYml = [
			"providers:",
			"  review-cold:",
			"    baseUrl: https://review-cold.invalid/v1",
			"    apiKey: REVIEW_COLD_PLANTED_KEY",
			"    api: openai-completions",
			"    discovery:",
			"      type: openai-models-list",
			"",
		].join("\n");
		const cold = "review-cold/review-cold-model";
		const listing = { baseUrl: "https://review-cold.invalid/", ids: ["review-cold-model"] };
		const config = { modelRoles: { review: requested } };
		expect(await launch(`@review,${cold}`, config, { modelsYml: coldYml, listing })).toEqual({
			start: copySelector,
			requests: [],
			error: `No API key found for ${copy.provider}.`,
		});
	});

	// `--model "@review,openai/gpt-audio"`, with `review` assigned the refused selector, resolves at launch to Kilo's
	// copy, as before this change: no refusal, no notice and no role chain at startup. With a `default` chain the
	// missing-key walk at the first prompt answers; otherwise the prompt fails on Kilo's missing key.
	test.each([
		{ name: "a default chain", chains: { default: ["openai/gpt-5"] } as Record<string, string[]>, answers: true },
		{ name: "the role selector's own chain", chains: { [requested]: ["openai/gpt-5"] }, answers: false },
		{ name: "an openai/* chain", chains: { "openai/*": [gpt4oMini] }, answers: false },
	])(
		"a list naming @review whose model is refused starts on the role's copy, as before: $name",
		async ({ chains, answers }) => {
			const config = { modelRoles: { review: requested }, "retry.fallbackChains": chains };
			expect(await launch("@review,openai/gpt-audio", config)).toEqual({
				start: copySelector,
				requests: answers ? ["openai/gpt-5"] : [],
				...(answers ? {} : { error: `No API key found for ${copy.provider}.` }),
			});
		},
	);

	// Inside a list, a role's chain is read under its pattern as configured, as before this change: with
	// `review: OpenAI/<id>`, `--models @review,openai/gpt-audio` reads `OpenAI/*`, not `openai/*`.
	test("a list naming @review whose pattern is OpenAI/<id> reads its chain as configured, as before", async () => {
		const config = {
			modelRoles: { review: "OpenAI/gpt-4o-search-preview" },
			"retry.fallbackChains": { "OpenAI/*": ["openai/gpt-5"], "openai/*": [gpt4oMini] },
		};
		const listed = await launch(undefined, config, { args: ["--models", "@review,openai/gpt-audio"], scoped: true });
		expect(listed).toEqual({ start: "openai/gpt-5", requests: ["openai/gpt-5"] });
	});

	// An entry of a chain is not the selector the user typed: a keyless-copy entry in the chain of a role that was
	// never refused leaves the role's own not-found notice, as before this change.
	test("a keyless-copy chain entry does not rename the not-found notice", async () => {
		const config = {
			modelRoles: { review: "openai/gpt-planted-unserved-9" },
			"retry.fallbackChains": { review: ["openai/gpt-audio"] },
		};
		expect(await launch("@review", config)).toEqual({
			start: null,
			notice: expect.stringContaining('Model "@review" not found'),
			requests: [],
			error: "No model selected.",
		});
	});

	// `review` is assigned the requested selector, so its chain key is `review`, which has no `retry.fallbackChains`
	// key of its own and takes `default`'s entries. The notice names the key the user wrote, `default`.
	test("a role that takes the default chain names default in the notice", async () => {
		const config = {
			modelRoles: { review: requested, default: gpt4oMini },
			"retry.fallbackChains": { default: [gpt4o] },
		};
		expect(await launch(requested, config)).toEqual({
			start: gpt4o,
			notice: served(gpt4o, "default"),
			requests: [gpt4o],
		});
	});

	// With `modelRoles.default` set, the `default` chain starts at that role's model, ahead of its entries, as runtime
	// fallback does; the notice says it is the role's model, not an entry of the chain.
	test("the default chain under modelRoles.default starts on the role's model, and says so", async () => {
		const config = { modelRoles: { default: gpt4oMini }, "retry.fallbackChains": { default: [gpt4o] } };
		expect(await launch(requested, config)).toEqual({
			start: gpt4oMini,
			notice: `Model "${requested}" not started: ${reason()}; using its fallback "${gpt4oMini}", the "default" role's model, which heads retry.fallbackChains["default"]`,
			requests: [gpt4oMini],
		});
	});

	test("--provider openai with a thinking suffix: the chain serves at that level", async () => {
		const gpt5 = "openai/gpt-5";
		const config = { "retry.fallbackChains": { [requested]: [gpt5] } };
		const flags = { level: true, args: ["--provider", "openai"] };
		expect(await launch("gpt-4o-search-preview:high", config, flags)).toEqual({
			start: gpt5,
			startLevel: Effort.High,
			notice: served(gpt5, requested, `${requested}:high`),
			requests: [gpt5],
		});
	});

	// A keyed models.yml `OpenAI` beside the bundled, keyless `openai`: `OpenAI/<id>` names the custom provider, whose
	// exact id wins over the case variant. It is refused for that provider, and its `default` chain serves.
	test("a keyed models.yml OpenAI beside keyless openai: OpenAI/<id> is refused and the chain serves", async () => {
		const customOpenAI = [
			"providers:",
			"  OpenAI:",
			"    baseUrl: https://openai-custom.invalid/v1",
			"    apiKey: OPENAI_CUSTOM_PLANTED_KEY",
			"    api: openai-completions",
			"    models:",
			"      - id: gpt-planted-custom",
			"",
		].join("\n");
		const typed = "OpenAI/gpt-4o-search-preview";
		const entry = "OpenAI/gpt-planted-custom";
		const config = { "retry.fallbackChains": { default: [entry] } };
		expect(await launch(typed, config, { openaiKeyless: true, modelsYml: customOpenAI })).toEqual({
			start: entry,
			notice: `Model "${typed}" not started: ${reason("OpenAI")}; using its fallback "${entry}" from retry.fallbackChains["default"]`,
			requests: [entry],
		});
	});

	// A role whose pattern types the provider in another case reads the chain the same way as a selector does.
	test("@review whose role pattern is OpenAI/<id>: its openai/* chain serves", async () => {
		const typed = "OpenAI/gpt-4o-search-preview";
		const config = { modelRoles: { review: typed }, "retry.fallbackChains": { "openai/*": [gpt4o] } };
		expect(await launch("@review", config)).toEqual({
			start: gpt4o,
			notice: served(gpt4o, "openai/*", typed),
			requests: [gpt4o],
		});
	});

	// With `openai` disabled, the provider is still spelled as the registry holds it, so `OpenAI/<id>` reads `openai/*`.
	test("openai disabled: OpenAI/<id> still reads its openai/* chain", async () => {
		const typed = "OpenAI/gpt-4o-search-preview";
		const sonnet = "anthropic/claude-sonnet-4-5";
		const config = { disabledProviders: ["openai"], "retry.fallbackChains": { "openai/*": [sonnet] } };
		expect(await launch(typed, config, { keyed: ["anthropic"] })).toEqual({
			start: sonnet,
			notice: served(sonnet, "openai/*", typed),
			requests: [sonnet],
		});
	});

	// A copy on a provider with no bundled catalog is the literal id of a provider the user configured (#8800): it is
	// not refused, even with no credentials, so the session starts there and the prompt fails on that provider's missing
	// key, as before. `myrouter` is registered at runtime with no key and lists a flat `openai/...` id.
	test("a provider with no bundled catalog and no credentials: its copy is not refused (control)", async () => {
		const registerMyRouter = (registry: ModelRegistry) =>
			registry.registerProvider("myrouter", {
				baseUrl: "https://myrouter.invalid/v1",
				api: "openai-completions",
				oauth: {
					name: "Planted login",
					async login() {
						throw new Error("this test does not log in");
					},
				},
				models: [
					{
						id: "openai/gpt-planted-custom-1",
						name: "planted custom",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 8192,
						maxTokens: 1024,
					},
				],
			});
		expect(await launch("openai/gpt-planted-custom-1", {}, { register: registerMyRouter })).toEqual({
			start: "myrouter/openai/gpt-planted-custom-1",
			requests: [],
			error: "No API key found for myrouter.",
		});
	});

	/** Registers a keyless runtime provider `id` listing the model ids `models`, as an extension can. */
	const registerKeyless = (id: string, models: string[]) => (registry: ModelRegistry) =>
		registry.registerProvider(id, {
			baseUrl: `https://${id.toLowerCase()}-planted.invalid/v1`,
			api: "openai-completions",
			oauth: {
				name: "Planted login",
				async login() {
					throw new Error("this test does not log in");
				},
			},
			models: models.map(model => ({
				id: model,
				name: model,
				reasoning: false,
				input: ["text" as const],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8192,
				maxTokens: 1024,
			})),
		});

	// A role whose pattern is the selector reads the role selector's chain, never the refused copy's: the copy's
	// exact key (`kilo/openai/<id>`) does not beat the selector's `openai/*`, as for the selector typed alone.
	test("@review whose pattern is refused reads openai/*, not the copy's own chain key", async () => {
		const config = {
			modelRoles: { review: requested },
			"retry.fallbackChains": { "openai/*": [gpt4o], [copySelector]: [gpt4oMini] },
		};
		expect(await launch("@review", config)).toEqual({
			start: gpt4o,
			notice: served(gpt4o, "openai/*"),
			requests: [gpt4o],
		});
	});

	// A role whose second pattern is refused serves that pattern's own chain, as the selector typed alone would.
	test("@review whose second pattern is refused serves that pattern's chain", async () => {
		const config = {
			modelRoles: { review: `openai/gpt-planted-unserved-9,${requested}` },
			"retry.fallbackChains": { [requested]: [gpt4o] },
		};
		expect(await launch("@review", config)).toEqual({
			start: gpt4o,
			notice: served(gpt4o, requested),
			requests: [gpt4o],
		});
	});

	// A keyed `openai` beside a keyless runtime `OpenAI`: the refusal is judged for the provider the caller typed,
	// `openai`, not for its case twin, so the selector's chain serves, with and without `--provider` and `:high`.
	const providerArgs: string[] = ["--provider", "openai"];
	test.each([
		{ name: "--model openai/<id>", model: requested, args: [] as string[], level: undefined },
		{ name: "--model openai/<id>:high", model: `${requested}:high`, args: [] as string[], level: Effort.High },
		{ name: "--provider openai --model <id>", model: "gpt-4o-search-preview", args: providerArgs, level: undefined },
		{
			name: "--provider openai --model <id>:high",
			model: "gpt-4o-search-preview:high",
			args: providerArgs,
			level: Effort.High,
		},
	])("a keyless OpenAI beside keyed openai, $name: the chain serves", async ({ model, args, level }) => {
		const gpt5 = "openai/gpt-5";
		const typed = level ? `${requested}:high` : requested;
		const config = { "retry.fallbackChains": { [requested]: [gpt5] } };
		const register = registerKeyless("OpenAI", ["gpt-planted-twin"]);
		expect(await launch(model, config, { args, register, level: level !== undefined })).toEqual({
			start: gpt5,
			...(level ? { startLevel: level } : {}),
			notice: served(gpt5, requested, typed),
			requests: [gpt5],
		});
	});

	// A keyed, discovery-only `OpenAI` with no model rows yet keeps its exact id, so `OpenAI/<id>` reads `OpenAI/*`.
	test("a keyed discovery-only OpenAI with no rows: OpenAI/<id> reads its OpenAI/* chain", async () => {
		const discoveryOpenAI = [
			"providers:",
			"  OpenAI:",
			"    baseUrl: https://openai-discovery-planted.invalid/v1",
			"    apiKey: OPENAI_DISCOVERY_PLANTED_KEY",
			"    api: openai-completions",
			"    discovery:",
			"      type: openai-models-list",
			"",
		].join("\n");
		const typed = "OpenAI/gpt-4o-search-preview";
		const config = { "retry.fallbackChains": { "OpenAI/*": [gpt4o] } };
		expect(await launch(typed, config, { modelsYml: discoveryOpenAI })).toEqual({
			start: gpt4o,
			notice: `Model "${typed}" not started: ${reason("OpenAI")}; using its fallback "${gpt4o}" from retry.fallbackChains["OpenAI/*"]`,
			requests: [gpt4o],
		});
	});

	// A keyless runtime `Kilo` has no bundled catalog of its own (the bundled one is `kilo`'s), so its literal flat id
	// is not refused, as for `myrouter` above.
	test("a keyless custom Kilo keeps its literal match (control as myrouter)", async () => {
		const register = registerKeyless("Kilo", ["openai/gpt-planted-custom-1"]);
		expect(await launch("openai/gpt-planted-custom-1", {}, { register })).toEqual({
			start: "Kilo/openai/gpt-planted-custom-1",
			requests: [],
			error: "No API key found for Kilo.",
		});
	});

	/**
	 * A real spawn (`runSubprocess`, with the real `createAgentSession`) of a subagent with `modelOverride`, its parent
	 * on `openai/gpt-4o`, `openai` keyed and `config` in the settings: its exit code, its output, and where each session
	 * it created started, with that session's notice.
	 */
	async function spawn(modelOverride: string[], config: Record<string, unknown> = {}) {
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("openai", "test-key");
		const name = `spawn-${Snowflake.next()}`;
		const dir = tempDir.join(name);
		await fs.mkdir(dir, { recursive: true });
		const registry = new ModelRegistry(auth, tempDir.join(name, "models.yml"), {
			fetch: async () => new Response("", { status: 404 }),
		});
		const createSession = sdkModule.createAgentSession;
		const started: Array<{ start: string | null; notice: string | undefined }> = [];
		vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
			const created = await createSession(options);
			started.push({
				start: created.session.model ? formatModelString(created.session.model) : null,
				notice: created.modelFallbackMessage,
			});
			const mock = createMockModel();
			created.session.agent.streamFn = (target, context, streamOptions) => {
				mock.push({ content: ["done"] });
				return mock.stream(target, context, streamOptions);
			};
			return created;
		});
		try {
			const result = await runSubprocess(
				executorOptions({
					cwd: dir,
					modelOverride,
					parentActiveModelPattern: gpt4o,
					settings: Settings.isolated(config),
					modelRegistry: registry,
					authStorage: auth,
				}),
			);
			return { exitCode: result.exitCode, output: result.output, started };
		} finally {
			auth.close();
		}
	}

	// A subagent whose model is refused and whose chain is empty runs on its parent's model, and its notice names the
	// refused copy.
	test("a task spawn whose model is refused, with no chain, runs on its parent's model", async () => {
		expect(await spawn([requested])).toEqual({
			exitCode: 0,
			output: "done",
			started: [{ start: gpt4o, notice: `${refusal}. Using parent model ${gpt4o}` }],
		});
	});

	// A subagent's model list is a list too: with every selector refused it resolves as before this change, whatever
	// the chains say, and runs on its parent's model.
	test.each([
		{ name: "no chain", config: {} as Record<string, unknown> },
		{
			name: "the selectors' own chains",
			config: { "retry.fallbackChains": { "openai/gpt-audio": ["openai/o4-mini"], [requested]: ["openai/gpt-5"] } },
		},
		{ name: "an openai/* chain", config: { "retry.fallbackChains": { "openai/*": [gpt4oMini] } } },
	])("a task spawn with two refused models runs on its parent's model, as before: $name", async ({ config }) => {
		expect(await spawn(["openai/gpt-audio", requested], config)).toEqual({
			exitCode: 0,
			output: "done",
			started: [{ start: gpt4o, notice: undefined }],
		});
	});

	// A subagent's model list that names a role reads the role's chain under its pattern as configured, as before this
	// change: with `review: OpenAI/<id>`, `["@review", "openai/gpt-audio"]` starts on the `OpenAI/*` chain's entry.
	test("a task spawn with a list naming @review typed OpenAI/<id> reads its chain as configured, as before", async () => {
		const config = {
			modelRoles: { review: "OpenAI/gpt-4o-search-preview" },
			"retry.fallbackChains": { "OpenAI/*": ["openai/gpt-5"] },
		};
		expect(await spawn(["@review", "openai/gpt-audio"], config)).toEqual({
			exitCode: 0,
			output: "done",
			started: [{ start: "openai/gpt-5", notice: undefined }],
		});
	});

	// The fixture hides every provider credential variable that omp's tables name, so no ambient key decides a case.
	// A name-suffix filter leaves `AWS_BEARER_TOKEN_BEDROCK`, which keys Amazon Bedrock. `KILO_API_KEY` is planted at
	// module load, so this fails wherever the fixture stops hiding the table's names.
	test("the fixture hides every provider credential variable that omp's tables name", () => {
		const visible = [...providerCredentialEnv].filter(
			name => process.env[name] !== undefined || Bun.env[name] !== undefined,
		);
		expect({ visible, kilo: getEnvApiKey("kilo") }).toEqual({ visible: [], kilo: undefined });
	});
});
