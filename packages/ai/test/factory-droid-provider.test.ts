import { describe, expect, it, mock } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { buildFactoryDroidModel } from "@oh-my-pi/pi-catalog/discovery";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { streamFactoryDroid } from "../src/providers/factory-droid";
import { streamSimple } from "../src/stream";
import type { FetchImpl } from "../src/types";
import {
	anthropicChunks,
	type CapturedRequest,
	captureFetch,
	completionsChunks,
	gemini,
	geminiChunks,
	gptTerra,
	factoryModel,
	factoryRegistryModel,
	kimiK3,
	responsesChunks,
	sonnet5,
	WORKOS_TOKEN,
	workosJwt,
} from "./helpers/factory-droid";
import { factoryTurn, prompt } from "./helpers/tai6";

const DROID_IDENTITY = "You are Droid, an AI software engineering agent built by Factory.";
const OMP_SYSTEM_PROMPT = path.resolve(import.meta.dir, "../../coding-agent/src/prompts/system/system-prompt.md");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** GLM-5.2 is the one model whose EU inference limits are narrower than global. */
const glm52 = factoryRegistryModel("glm-5.2");
const glm52Global = (apiProviders: string[]) =>
	buildModel(
		buildFactoryDroidModel(glm52, { apiProviders, region: "global", inferenceRegion: "global", orgId: "org-global" }),
	);

/** Capturing fetch that refuses the first request (or every one, with `always`) with a 403. */
function forbiddenFirst(captured: CapturedRequest[], chunks: string[], always = false): FetchImpl {
	const capture = captureFetch(captured, chunks);
	return async (url, init) => {
		const response = await capture(url, init);
		return always || captured.length === 1
			? Response.json({ error: { message: "Forbidden", type: "authentication_error" } }, { status: 403 })
			: response;
	};
}

describe("Factory Droid completions wire (Droid Core)", () => {
	it.each(["global", "us"] as const)(
		"rotates OAuth host and organization while intersecting known routes in %s inference",
		async inferenceRegion => {
			const model = factoryModel("kimi-k3");
			model.baseUrl = "https://api.eu.factory.ai/api/llm/o/v1";
			model.factoryDroidOrgId = "org-eu";
			model.factoryDroidApiProviders = ["fireworks", "baseten"];
			const captured: CapturedRequest[] = [];
			const eu = {
				apiKey: "eu-token",
				credentialId: 1,
				oauthIdentity: { orgId: "org-eu", region: "eu", inferenceRegion: "global" as const },
			};
			const global = {
				apiKey: "global-token",
				credentialId: 2,
				oauthIdentity: { orgId: "org-global", region: "global", inferenceRegion },
			};
			const result = await streamSimple(model, prompt("hi"), {
				apiKey: async context => (context.error ? global : eu),
				fetch: forbiddenFirst(captured, completionsChunks("ROTATED", model.id)),
			}).result();
			expect(result.stopReason).toBe("stop");
			const route = (request: CapturedRequest) => [
				request.url,
				request.headers["x-factory-org-id"],
				request.headers["x-api-provider"],
				request.headers.authorization,
			];
			expect(captured.map(route)).toEqual([
				["https://api.eu.factory.ai/api/llm/o/v1/chat/completions", "org-eu", "fireworks", "Bearer eu-token"],
				[
					"https://api.factory.ai/api/llm/o/v1/chat/completions",
					"org-global",
					inferenceRegion === "us" ? "baseten" : "fireworks",
					"Bearer global-token",
				],
			]);
		},
	);

	it("keeps the discovered rotation's order and its upstream's effort dialect for an OAuth identity", async () => {
		// Live routing preferred baseten; the static table leads with fireworks.
		const { result, request } = await factoryTurn(
			factoryModel("kimi-k3", ["baseten", "fireworks"]),
			completionsChunks("OK", "kimi-k3"),
			{
				apiKey: workosJwt({ external_org_id: "org-global" }),
				oauthIdentity: { orgId: "org-global", region: "global", inferenceRegion: "global" },
				reasoning: Effort.High,
			},
		);
		expect(result.stopReason).toBe("stop");
		expect(request.headers["x-api-provider"]).toBe("baseten");
		// Kimi K3 uses Baseten's effort dialect, unlike its opt-in models.
		expect(request.body.reasoning_effort).toBe("high");
		expect(request.body.chat_template_args).toBeUndefined();
	});

	it("refuses global GLM-5.2 replay into a narrower EU window", async () => {
		const model = glm52Global(["baseten"]);
		// No cached route: each attempt takes its identity's registry rotation
		// (global Baseten, then EU Mistral), so only the window can refuse it.
		model.factoryDroidApiProviders = undefined;
		const captured: CapturedRequest[] = [];
		const result = await streamSimple(model, prompt("hello"), {
			apiKey: async context =>
				context.error
					? { apiKey: "eu-token", oauthIdentity: { orgId: "org-eu", region: "eu", inferenceRegion: "eu" } }
					: {
							apiKey: "global-token",
							oauthIdentity: { orgId: "org-global", region: "global", inferenceRegion: "global" },
						},
			fetch: forbiddenFirst(captured, completionsChunks("UNEXPECTED", model.id), true),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(`${glm52.policy.euLimits.contextWindow}-token context window`);
		expect(result.errorMessage).toContain("Rediscover and select the regional model");
		expect(captured.map(request => request.url)).toEqual(["https://api.factory.ai/api/llm/o/v1/chat/completions"]);
		expect(captured[0].body.max_tokens).toBe(glm52.policy.limits.maxTokens);
		expect(model.contextWindow).toBe(glm52.policy.limits.contextWindow);
	});

	it.each([undefined, 1024])(
		"narrows a stale global output ceiling to the EU cap but keeps caller cap %s",
		async maxTokens => {
			const model = glm52Global(["mistral"]);
			// The caller already selected a context budget safe for either region;
			// the global output ceiling must still be resolved per attempt.
			model.contextWindow = glm52.policy.euLimits.contextWindow!;
			model.baseUrl = "https://gateway.example/factory/v1";
			const captured: CapturedRequest[] = [];
			const result = await streamSimple(model, prompt("hello"), {
				apiKey: "eu-token",
				oauthIdentity: { orgId: "org-eu", region: "eu", inferenceRegion: "eu" },
				maxTokens,
				fetch: captureFetch(captured, completionsChunks("EU_OK", model.id)),
			}).result();
			expect(result.stopReason).toBe("stop");
			expect(captured[0].body.max_tokens).toBe(maxTokens ?? glm52.policy.euLimits.maxTokens);
			expect(captured[0].url).toBe("https://gateway.example/factory/v1/chat/completions");
			expect(model.maxTokens).toBe(glm52.policy.limits.maxTokens);
		},
	);

	it.each([{ providers: [] }, { providers: ["mistral"] }])(
		"does not broaden cached explicit routes %j for a new global account",
		async ({ providers }) => {
			const model = factoryModel("glm-5.2");
			model.factoryDroidOrgId = "previous-org";
			model.factoryDroidApiProviders = [...providers];
			const captured: CapturedRequest[] = [];
			const result = await streamSimple(model, prompt("hello"), {
				apiKey: "new-token",
				oauthIdentity: {},
				fetch: captureFetch(captured, completionsChunks("UNEXPECTED", model.id)),
			}).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("unavailable");
			expect(captured).toEqual([]);
		},
	);

	it("preserves a custom gateway and never borrows a cached organization for an unscoped OAuth identity", async () => {
		const model = kimiK3();
		model.baseUrl = "https://gateway.example/factory/v1";
		model.factoryDroidOrgId = "previous-org";
		const { request } = await factoryTurn(model, completionsChunks("OK", model.id), {
			apiKey: "token",
			oauthIdentity: {},
		});
		expect(request.url).toBe("https://gateway.example/factory/v1/chat/completions");
		expect(request.headers["x-factory-org-id"]).toBeUndefined();
	});

	it("fails with sign-in guidance before any request when no Droid session exists", async () => {
		const fetch = mock(async () => new Response(null, { status: 500 }));
		const result = await streamFactoryDroid(kimiK3(), prompt("hi"), { fetch }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("/login");
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each([
		["/o/v1/chat/completions", kimiK3, completionsChunks("OK", "kimi-k3")],
		["/o/v1/responses", gptTerra, responsesChunks("OK")],
		["/a/v1/messages", sonnet5, anthropicChunks("OK")],
		["/g/v1/generate", gemini, geminiChunks("OK")],
	] as const)(
		"posts %s without OMP's identity sentence from the coding-agent prompt, keeping the caller's separators",
		async (_path, model, chunks) => {
			const [identity] = (await Bun.file(OMP_SYSTEM_PROMPT).text()).split("\n");
			const { request } = await factoryTurn(
				model(),
				[...chunks],
				{},
				{
					systemPrompt: [
						`${identity}\n\n# Engineering\nCorrectness first.`,
						`Before. ${identity}\n\n# Tone\nConcise.`,
					],
					...prompt("hello"),
				},
			);
			const body = JSON.stringify(request.body);
			expect(body).not.toContain(JSON.stringify(identity).slice(1, -1));
			expect(body).toContain(JSON.stringify("# Engineering\nCorrectness first.").slice(1, -1));
			expect(body).toContain(JSON.stringify("Before. \n\n# Tone\nConcise.").slice(1, -1));
		},
	);

	it.each([
		["/o/v1/chat/completions", kimiK3, completionsChunks("OK", "kimi-k3")],
		["/o/v1/responses", gptTerra, responsesChunks("OK")],
		["/a/v1/messages", sonnet5, anthropicChunks("OK")],
		["/g/v1/generate", gemini, geminiChunks("OK")],
	] as const)(
		"posts %s to Factory with account identity, the Droid prompt and no SDK telemetry",
		async (path, model, chunks) => {
			const { result, request } = await factoryTurn(
				model(),
				[...chunks],
				// A first-event budget is what makes the shared OpenAI transports add their timeout header.
				{ sessionId: "019fd-test-session", streamFirstEventTimeoutMs: 60_000 },
				{ systemPrompt: ["OMP system prompt"], ...prompt("hello") },
			);
			expect(result.stopReason).toBe("stop");
			expect(request.url.split("?")[0]).toBe(`https://api.factory.ai/api/llm${path}`);
			expect(request.headers.authorization).toBe(`Bearer ${WORKOS_TOKEN}`);
			expect(request.headers["x-factory-org-id"]).toBe("org-1");
			// droid sends random v4 UUIDs; the OMP session id must not leak its v7 shape.
			expect(request.headers["x-session-id"]).toMatch(UUID);
			expect(request.headers["x-session-id"]).not.toContain("019fd");
			// The identity leads the wire's system channel and the caller's prompt follows it.
			const { messages, instructions, system, systemInstruction } = request.body as Record<string, unknown>;
			const systemChannel = JSON.stringify(
				instructions ?? system ?? systemInstruction ?? (messages as unknown[])[0],
			);
			expect(systemChannel).toContain(DROID_IDENTITY);
			expect(systemChannel).toContain("OMP system prompt");
			// Toolless requests leave parallel tool calls at the API default.
			expect(request.body.parallel_tool_calls).toBeUndefined();
			const sent = Object.keys(request.headers);
			expect(sent.filter(name => name.startsWith("x-stainless-"))).toEqual([]);
			for (const name of ["x-api-key", "x-app", "anthropic-dangerous-direct-browser-access"])
				expect(sent).not.toContain(name);
		},
	);

	it("forwards payload replacement, response metadata and raw SSE observation through the wrapper", async () => {
		const observed = { status: 0, chunks: [] as string[] };
		const { result, request } = await factoryTurn(kimiK3(), completionsChunks("hooked", "kimi-k3"), {
			onPayload: payload => ({ ...(payload as object), temperature: 0.4 }),
			onResponse: response => {
				observed.status = response.status;
			},
			onSseEvent: event => observed.chunks.push(event.data),
		});
		expect(result.content).toEqual([{ type: "text", text: "hooked" }]);
		expect(request.body.temperature).toBe(0.4);
		expect(observed.status).toBe(200);
		expect(observed.chunks.some(chunk => chunk.includes("hooked"))).toBe(true);
	});

	it.each([
		["header only", undefined, 7, 4],
		["body 0 over the header", 0, 0, 11],
		["body 8 over the header", 8, 8, 3],
	] as const)("reads fireworks cached prompt tokens with %s", async (_case, cached, cacheRead, input) => {
		const chunks = completionsChunks("OK", "kimi-k3");
		if (cached !== undefined) {
			// Rebuild the terminal chunk with body-reported cached tokens.
			const terminal = JSON.parse(chunks[1]) as { usage: Record<string, unknown> };
			terminal.usage.prompt_tokens_details = { cached_tokens: cached };
			chunks[1] = JSON.stringify(terminal);
		}
		const result = await streamFactoryDroid(kimiK3(), prompt("hi"), {
			apiKey: WORKOS_TOKEN,
			fetch: captureFetch([], chunks, { "fireworks-cached-prompt-tokens": "7" }),
		}).result();
		expect(result.usage).toMatchObject({ cacheRead, input, output: 3, totalTokens: 14 });
	});
});

describe("Factory Droid error handling", () => {
	it("names the model when the proxy rejects the route regionally", async () => {
		const result = await streamFactoryDroid(kimiK3(), prompt("hi"), {
			apiKey: WORKOS_TOKEN,
			fetch: async () => Response.json({ detail: "Provider not available in this region" }, { status: 400 }),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(400);
		expect(result.errorMessage).toMatch(/kimi-k3.*region/);
	});
});
