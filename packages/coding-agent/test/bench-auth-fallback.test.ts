import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	Api,
	ApiKeyResolver,
	AssistantMessage,
	AssistantMessageEvent,
	Model,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	type BenchCommandArgs,
	type BenchDependencies,
	runBenchCommand,
} from "@oh-my-pi/pi-coding-agent/cli/bench-cli";
import {
	type BenchModelRegistry,
	type BenchRuntime,
	resolveBenchTargets,
} from "@oh-my-pi/pi-coding-agent/cli/bench-runtime";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as availability from "@oh-my-pi/pi-coding-agent/session/provider-exhaustion";
import { getModelDbPath, TempDir } from "@oh-my-pi/pi-utils";
import { endpoint as responsesEndpoint } from "../../ai/test/fixtures/openai-responses-server";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function fakeModel(provider: string, id: string, baseUrl = "https://example.test/v1"): Model<Api> {
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 4096,
		contextWindow: 128_000,
	});
}

function fakeStream(
	empty = false,
	disabledFeatures?: AssistantMessage["disabledFeatures"],
): AssistantMessageEventStream {
	const message = {
		role: "assistant",
		content: [],
		stopReason: "stop",
		usage: { input: 5, output: empty ? 0 : 20 },
		disabledFeatures,
		duration: 120,
		ttft: 30,
	} as unknown as AssistantMessage;
	const events = [
		...(empty ? [] : [{ type: "text_delta", delta: "hi" }]),
		{ type: "done", message },
	] as unknown as AssistantMessageEvent[];
	const iterator = (async function* () {
		for (const event of events) yield event;
	})();
	return Object.assign(iterator, { result: async () => message }) as unknown as AssistantMessageEventStream;
}

/** A stream that records the key its request resolves before replaying {@link fakeStream}. */
function keyRecordingStream(options: SimpleStreamOptions | undefined, keys: unknown[]): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	void (async () => {
		try {
			if (typeof options?.apiKey !== "function") throw new Error("Missing resolver");
			keys.push(await options.apiKey({ error: undefined, lastChance: false }));
			for await (const event of fakeStream()) stream.push(event);
		} catch (error) {
			stream.fail(error);
		}
	})();
	return stream;
}

function registryOf(models: Model<Api>[], authedProviders: string[], refreshed?: Model<Api>[]): BenchModelRegistry {
	const authed = (model: Model<Api>) => authedProviders.includes(model.provider);
	return {
		getAll: () => models,
		getAvailable: () => models.filter(authed),
		hasConfiguredAuth: authed,
		getApiKey: async model => (authed(model) ? "sk-test" : undefined),
		resolver: () => (() => Promise.resolve("sk-test")) as unknown as ApiKeyResolver,
		getDiscoverableProviders: () => (refreshed ? ["lm-studio"] : []),
		refresh:
			refreshed &&
			(async () => {
				models = refreshed;
			}),
	};
}

const sharedId = "openai/gpt-oss-20b";
const sharedModel = (provider: string) => fakeModel(provider, sharedId);
const credentialRegistry = () => registryOf([sharedModel("groq"), sharedModel("openrouter")], ["openrouter"]);

async function runBench(
	selector: string,
	modelRegistry: BenchModelRegistry,
	options: {
		flags?: BenchCommandArgs["flags"];
		stream?: BenchDependencies["streamSimple"] | null;
		runtime?: Omit<BenchRuntime, "modelRegistry">;
	} = {},
) {
	const stderr: string[] = [];
	const summary = await runBenchCommand(
		{ models: [selector], flags: { runs: 1, maxTokens: 64, ...options.flags } },
		{
			createRuntime: async () => ({ modelRegistry, ...options.runtime }),
			randomSessionId: () => "sess-1",
			writeStdout: () => {},
			writeStderr: text => stderr.push(text),
			setExitCode: () => {},
			streamSimple: options.stream === null ? undefined : (options.stream ?? (() => fakeStream())),
			now: options.stream === null ? undefined : () => 0,
			stdoutIsTTY: false,
		},
	);
	return { summary, stderr: stderr.join("") };
}

describe("bench discovery fallback", () => {
	it("re-resolves stale selectors and resolves a cache miss after refreshing", async () => {
		const stale = fakeModel("lm-studio", "model-a", "https://stale.test/v1");
		const fresh = fakeModel("lm-studio", "model-a", "https://fresh.test/v1");
		const newModel = fakeModel("lm-studio", "model-b");
		const registry = registryOf([stale], ["lm-studio"], [fresh, newModel]);
		const [first, second] = await resolveBenchTargets(["model-a", "model-b"], registry, undefined, () => {});
		expect(first.model.baseUrl).toBe(fresh.baseUrl);
		expect(second.model.id).toBe("model-b");
	});

	it("throws the original selector error if discovery still misses it", async () => {
		const registry = registryOf([], [], []);
		await expect(resolveBenchTargets(["local-27b"], registry, undefined, () => {})).rejects.toThrow(/local-27b/);
	});

	it.each([false, true])("reports only the final redirect decision (redirect: %s)", async redirects => {
		const groq = sharedModel("groq");
		const openrouter = sharedModel("openrouter");
		const refreshed = [groq, fakeModel("acme", "other")];
		if (redirects) refreshed.push(openrouter);
		const registry = registryOf([groq, openrouter], ["openrouter"], refreshed);
		const stderr: string[] = [];
		const [target] = await resolveBenchTargets([sharedId, "other"], registry, undefined, text => stderr.push(text));
		expect(target.model.provider).toBe(redirects ? "openrouter" : "groq");
		expect(stderr.filter(text => text.includes("no credentials for"))).toHaveLength(redirects ? 1 : 0);
	});
});

describe("default bench runtime", () => {
	it("hydrates credential-scoped model caches before selector resolution", async () => {
		const tempDir = TempDir.createSync("omp-bench-runtime-");
		const apiKey = "bench-cache-test-key";
		const modelId = "cached-bench-model";
		const cacheDbPath = getModelDbPath(tempDir.path());
		await fs.mkdir(path.dirname(cacheDbPath), { recursive: true });
		try {
			writeModelCache(
				resolveModelCacheProviderId("opencode-go", { apiKey }),
				Date.now(),
				[fakeModel("opencode-go", modelId, "https://opencode.ai/zen/go/v1")],
				true,
				"",
				cacheDbPath,
			);
			const script = `
				import { createDefaultBenchRuntime, resolveBenchTargets } from "./packages/coding-agent/src/cli/bench-runtime.ts";
				const runtime = await createDefaultBenchRuntime();
				try {
				const [target] = await resolveBenchTargets(
						["opencode-go/${modelId}"],
						runtime.modelRegistry,
						runtime.settings,
						() => {},
					);
					console.log(target.model.provider + "/" + target.model.id);
				} finally {
					runtime.close?.();
				}
			`;
			const child = Bun.spawn([process.execPath, "-e", script], {
				cwd: path.resolve(import.meta.dir, "../../.."),
				env: {
					...process.env,
					NO_COLOR: "1",
					OPENCODE_API_KEY: apiKey,
					PI_CODING_AGENT_DIR: tempDir.path(),
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);

			expect(exitCode).toBe(0);
			expect(stderr).toBe("");
			expect(stdout.trim()).toBe(`opencode-go/${modelId}`);
		} finally {
			await tempDir.remove();
		}
	});
});

describe("bench OAuth account selection", () => {
	it("uses the selected account for every request instead of rotating", async () => {
		const auth = createInMemoryAuthStorage();
		try {
			await auth.credentials.set(
				"anthropic",
				["a", "b"].map(suffix => ({
					type: "oauth" as const,
					access: `access-${suffix}`,
					refresh: `refresh-${suffix}`,
					expires: Date.now() + 3_600_000,
					accountId: suffix,
					email: `${suffix}@example.com`,
					orgId: suffix,
				})),
			);
			const model = fakeModel("anthropic", "test-model");
			const keys: unknown[] = [];
			const { summary } = await runBench("anthropic/test-model", registryOf([model], ["anthropic"]), {
				flags: { account: 2, runs: 2, json: true },
				runtime: { oauth: auth.oauth },
				stream: (_model, _context, options) => keyRecordingStream(options, keys),
			});
			expect(summary.failures).toBe(0);
			expect(keys).toEqual(["access-b", "access-b"]);
		} finally {
			auth.close();
		}
	});
});

describe("bench selector precedence", () => {
	it("does not send a benchmark to an exhausted credential fallback and uses it after recovery", async () => {
		const registry = credentialRegistry();
		const blocked = spyOn(availability, "isProviderExhausted").mockImplementation(
			provider => provider === "openrouter",
		);
		let calls = 0;
		const stream = () => {
			calls += 1;
			return fakeStream();
		};
		try {
			const excluded = await runBench(sharedId, registry, { stream });
			expect(excluded.summary.models[0].model).toBe(`groq/${sharedId}`);
			expect(excluded.summary.failures).toBe(1);
			expect(calls).toBe(0);
			blocked.mockReturnValue(false);
			const recovered = await runBench(sharedId, registry, { stream });
			expect(recovered.summary.models[0].model).toBe(`openrouter/${sharedId}`);
			expect(recovered.summary.failures).toBe(0);
			expect(calls).toBe(1);
		} finally {
			blocked.mockRestore();
		}
	});

	it("redirects an ambiguous shared ID to an authenticated provider", async () => {
		const { summary, stderr } = await runBench(sharedId, credentialRegistry());
		expect(summary.models[0].model).toBe(`openrouter/${sharedId}`);
		expect(summary.failures).toBe(0);
		expect(stderr).toContain('no credentials for "groq"');
		expect(stderr).toContain(`openrouter/${sharedId}`);
	});

	it("does not redirect to an authenticated provider whose local ID differs", async () => {
		const modelId = "gpt-oss-20b";
		const registry = registryOf([fakeModel("fireworks", modelId), sharedModel("openrouter")], ["openrouter"]);
		const { summary } = await runBench(modelId, registry);
		expect(summary.models[0]).toMatchObject({ model: `fireworks/${modelId}`, results: [{ ok: false }] });
		expect(summary.failures).toBe(1);
	});

	it("resolves a configured role to an authenticated model", async () => {
		const settings = Settings.isolated({ modelRoles: { task: `openrouter/${sharedId}` } });
		const { summary } = await runBench("task", credentialRegistry(), { runtime: { settings } });
		expect(summary.models[0].model).toBe(`openrouter/${sharedId}`);
		expect(summary.failures).toBe(0);
	});

	it.each([false, true])("honors an unauthenticated pinned provider (role: %s)", async role => {
		const model = `groq/${sharedId}`;
		const settings = Settings.isolated({ modelRoles: { task: model } });
		const { summary, stderr } = await runBench(role ? "task" : model, credentialRegistry(), {
			runtime: { settings },
		});
		expect(summary.models[0]).toMatchObject({ model, results: [{ ok: false }] });
		expect(summary.failures).toBe(1);
		expect(stderr).not.toContain("benchmarking");
	});
});

describe("bench empty-output guard", () => {
	it("reports a run with no streamed content and no tokens as a failure", async () => {
		const registry = registryOf([fakeModel("acme", "model-x")], ["acme"]);

		const { summary } = await runBench("acme/model-x", registry, { stream: () => fakeStream(true) });

		expect(summary.failures).toBe(1);
		const run = summary.models[0].results[0];
		expect(run.ok).toBe(false);
		if (!run.ok) expect(run.error).toContain("no output");
		expect(summary.models[0].stats).toBeNull();
	});
});

describe("bench Codex provider state", () => {
	it("closes request-owned Codex state after each run", async () => {
		const model = { ...fakeModel("openai-codex", "gpt-5.5"), api: "openai-codex-responses" } as Model;
		const captured: SimpleStreamOptions[] = [];
		let closed = 0;
		const { summary } = await runBench("openai-codex/gpt-5.5", registryOf([model], ["openai-codex"]), {
			flags: { runs: 2, json: true },
			stream: (_model, _context, options) => {
				if (!options?.providerSessionState) throw new Error("Missing request-owned provider state");
				captured.push(options);
				options.providerSessionState.set("codex-test", { close: () => closed++ });
				return fakeStream();
			},
		});
		expect(summary.failures).toBe(0);
		expect(captured).toHaveLength(2);
		expect(captured[0]?.providerSessionState).not.toBe(captured[1]?.providerSessionState);
		expect(captured.every(options => options.providerSessionState?.size === 0)).toBe(true);
		expect(closed).toBe(2);
	});
});

describe("bench standard Responses transport", () => {
	it.each([false, true])(
		"uses the standard Responses setting %s before falling back to HTTP on an HTTP-only gateway",
		async enabled => {
			let posts = 0;
			let upgrades = 0;
			const item = {
				type: "message",
				id: "msg_bench",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "OK" }],
			};
			const sse = [
				{ type: "response.created", response: { id: "resp_bench" } },
				{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
				{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "OK" },
				{ type: "response.output_item.done", output_index: 0, item },
				{
					type: "response.completed",
					response: {
						id: "resp_bench",
						status: "completed",
						usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
					},
				},
			]
				.map(event => `data: ${JSON.stringify(event)}\n\n`)
				.join("");
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					if (request.headers.get("upgrade")) {
						upgrades++;
						return new Response("HTTP only", { status: 426 });
					}
					if (request.method !== "POST") return new Response("Unexpected request", { status: 404 });
					posts++;
					return new Response(sse, { headers: { "content-type": "text/event-stream" } });
				},
			});
			try {
				const model = buildModel({
					provider: "openai",
					id: "gpt-5.4",
					name: "OpenAI gateway",
					api: "openai-responses",
					baseUrl: `http://127.0.0.1:${server.port}/v1`,
					preferWebsockets: true,
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 8192,
					maxTokens: 64,
				});
				const { summary } = await runBench("openai/gpt-5.4", registryOf([model], ["openai"]), {
					stream: null,
					flags: { maxTokens: 8, json: true },
					runtime: { settings: Settings.isolated({ "providers.openaiResponsesWebsockets": enabled }) },
				});
				expect(summary.failures).toBe(0);
				expect(summary.models[0]?.stats?.outputTokens).toBe(2);
				expect(posts).toBe(1);
				expect(upgrades).toBe(enabled ? 1 : 0);
			} finally {
				await server.stop(true);
			}
		},
	);

	it("does not report a WebSocket handshake as per-generation response-cache evidence", async () => {
		const fixture = responsesEndpoint(undefined, {
			upgradeHeaders: { "cf-aig-cache-status": "HIT", "x-request-id": "handshake-not-generation" },
		});
		try {
			const model = {
				...getBundledModel("openai", "gpt-5-mini"),
				baseUrl: `${fixture.server.url.origin}/v1`,
			};
			const { summary } = await runBench("openai/gpt-5-mini", registryOf([model], ["openai"]), {
				stream: null,
				flags: { cache: true, json: true, maxTokens: undefined, runs: undefined },
				runtime: { settings: Settings.isolated({ "providers.openaiResponsesWebsockets": true }) },
			});
			expect(summary.failures).toBe(0);
			expect(summary.models[0]?.stats?.outputTokens).toBe(3);
			const pair = summary.models[0]?.cachePairs?.[0];
			expect(pair?.cold.result).toMatchObject({ ok: true, transport: "websocket" });
			expect(pair?.cold.requestIdObserved).toBe(false);
			expect(pair?.cold.observations).not.toContain("response_cache_hit_observed");
			expect(fixture.requests).toHaveLength(2);
		} finally {
			await fixture.server.stop(true);
		}
	});
});

describe("bench service tier", () => {
	it("rejects a priority run that fell back to standard speed", async () => {
		const model = getBundledModel("anthropic", "claude-opus-4-5");
		if (!model) throw new Error("Missing Anthropic model");
		const { summary } = await runBench("anthropic/claude-opus-4-5", registryOf([model], ["anthropic"]), {
			flags: { serviceTier: "priority", json: true },
			stream: () => fakeStream(false, ["priority"]),
		});
		expect(summary.failures).toBe(1);
		expect(summary.models[0]?.results[0]).toMatchObject({ ok: false, error: expect.stringContaining("fell back") });
	});

	it.each([
		["flex", undefined, "flex", { openai: "flex" }],
		[
			"flex",
			"priority",
			"priority",
			{ openai: "priority", anthropic: "priority", google: "priority", devin: "priority" },
		],
		["none", undefined, undefined, {}],
		[undefined, undefined, undefined, {}],
	] as const)("resolves service tier (setting %s, flag %s)", async (setting, flag, expectedWire, expectedSummary) => {
		const settings =
			setting === undefined
				? undefined
				: Settings.isolated({
						"tier.openai": setting,
						"tier.anthropic": "none",
						"tier.google": "none",
					});
		const registry = registryOf([fakeModel("openai-codex", "gpt-5.5")], ["openai-codex"]);
		let wire: SimpleStreamOptions["serviceTier"];
		const { summary } = await runBench("openai-codex/gpt-5.5", registry, {
			flags: { serviceTier: flag, json: true },
			runtime: { settings },
			stream: (_model, _context, options) => {
				wire = options?.serviceTier;
				return fakeStream();
			},
		});
		expect(wire).toBe(expectedWire);
		expect(summary.serviceTierByFamily).toEqual(expectedSummary);
	});
});
