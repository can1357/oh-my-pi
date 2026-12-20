import { afterAll, afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelString, parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

// `openai/gpt-4o-search-preview` names openai, whose catalog lacks that id, while keyless aggregators (kilo, nanogpt)
// list a flat id spelled exactly that. With openai keyed, the session must not start on an aggregator's copy it has no
// key for: the selector's own `retry.fallbackChains` entry serves, with a notice, and only an empty or unusable chain
// stops, naming the copy it refused.
describe("--model provider/id whose only match is a keyless aggregator's flat id", () => {
	const requested = "openai/gpt-4o-search-preview";
	const gpt4o = "openai/gpt-4o";
	const gpt4oMini = "openai/gpt-4o-mini";
	const tempDir = TempDir.createSync("pi-cli-keyless-copy-");

	afterAll(() => {
		tempDir.removeSync();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * A real `--model <model>` launch (`buildSessionOptions`, then `createAgentSession`) with `openai` keyed, plus the
	 * providers in `keyed`, and `config` in the settings; then one prompt, where `failing` answers 429. The launch's
	 * exit, or where the session starts (with `level`, at what level), its notice, each request and the prompt's error.
	 */
	async function launch(
		model: string,
		config: Record<string, unknown> = {},
		setup: { keyed?: string[]; failing?: string; level?: boolean; openaiLists?: string[] } = {},
	) {
		const auth = createInMemoryAuthStorage();
		for (const provider of ["openai", ...(setup.keyed ?? [])]) auth.keys.setRuntime(provider, "test-key");
		const name = `launch-${Snowflake.next()}`;
		const dir = tempDir.join(name);
		await fs.mkdir(dir, { recursive: true });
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
				return new Response("", { status: 404 });
			},
		});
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
			const launched = await buildSessionOptions(
				parseArgs(["--model", model]),
				[],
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
	const refusal = `Model "${requested}" not found (${copySelector} matched, but ${copy.provider} has no credentials; add them, then select it by that name)`;
	const served = (entry: string, chainKey: string, selector = requested) =>
		`Model "${selector}" not started (${copySelector} matched, but ${copy.provider} has no credentials); using its fallback "${entry}" from retry.fallbackChains["${chainKey}"]`;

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
});
