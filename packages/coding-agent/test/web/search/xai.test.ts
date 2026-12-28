import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { generateOpenAIImage } from "@oh-my-pi/pi-ai/images/openai-images";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchXAI } from "@oh-my-pi/pi-coding-agent/web/search/providers/xai";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const SELECTED_MODEL_ID = "grok-selected-grounding";
const SELECTED_BASE_URL = "https://xai-grounding.example.test/v1";
const BUNDLED_BASE_URL = "https://api.x.ai/v1";
const ENV_BASE_URL = "https://xai-env.example.test/v1";
const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("xai", "selected-xai-key");
const modelRegistry = new ModelRegistry(authStorage, undefined, {
	ignoreLocalModelConfig: true,
	cacheDbPath: ":memory:",
});
const model = buildModel({
	id: SELECTED_MODEL_ID,
	name: "Selected xAI Grounding",
	api: "openai-responses",
	provider: "xai",
	baseUrl: SELECTED_BASE_URL,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 16_384,
});
const originalXaiBaseUrl = Bun.env.XAI_BASE_URL;

afterAll(() => {
	authStorage.close();
});

afterEach(() => {
	if (originalXaiBaseUrl === undefined) delete Bun.env.XAI_BASE_URL;
	else Bun.env.XAI_BASE_URL = originalXaiBaseUrl;
	vi.restoreAllMocks();
});

/** A fetch answering `body` as JSON that records the last request. */
function capture(body: unknown) {
	const seen: { url?: string; headers?: Headers; body?: Record<string, unknown> } = {};
	const fetch: FetchImpl = async (input, init) => {
		seen.url = String(input);
		seen.headers = new Headers(init?.headers);
		seen.body = init?.body ? JSON.parse(String(init.body)) : undefined;
		return Response.json(body);
	};
	return { fetch, seen };
}

function params(fetch: FetchImpl, extras: Partial<SearchParams> = {}): SearchParams {
	return {
		query: "Bun latest release",
		systemPrompt: "xAI test prompt",
		authStorage,
		modelRegistry,
		model,
		fetch,
		...extras,
	};
}

function search(output: unknown[], output_text?: string) {
	return searchXAI(params(capture({ id: "resp-relay", model: "grok-4.5", output_text, output }).fetch));
}

const LATEST = "Bun 1.3.12 is the latest release.";
const NARRATION = "I'll search for the latest Bun release.";
const citation = (url = "https://bun.com/blog/bun-v1-3-12") => ({ type: "url_citation", url, title: "Bun v1.3.12" });
/** A message output item with one `output_text` part per text. */
const msg = (text: string | string[], extra: object = {}) => ({
	type: "message",
	content: (Array.isArray(text) ? text : [text]).map(t => ({ type: "output_text", text: t })),
	...extra,
});

describe("xAI Responses answer extraction from relay output items", () => {
	it("uses the selected catalog model, endpoint, and credential provider", async () => {
		const { fetch, seen } = capture({
			id: "resp",
			model: SELECTED_MODEL_ID,
			output_text: "Selected transport answer.",
		});
		await searchXAI(params(fetch));
		expect(seen.url).toBe(`${SELECTED_BASE_URL}/responses`);
		expect(seen.headers?.get("authorization")).toBe("Bearer selected-xai-key");
		expect(seen.body?.model).toBe(SELECTED_MODEL_ID);
	});

	it.each<{ name: string; output: unknown[]; output_text?: string; answer: string }>([
		{
			name: "drops between-call narration and keeps the final substantive message",
			output_text: `${NARRATION}\n${LATEST}`,
			output: [msg(NARRATION), { type: "web_search_call", action: { sources: [citation()] } }, msg(LATEST)],
			answer: LATEST,
		},
		{
			name: "ignores text on non-message output items",
			output: [{ type: "reasoning", content: [{ type: "output_text", text: "Considering." }] }, msg(LATEST)],
			answer: LATEST,
		},
		{
			// Relays may omit the item's `type` or send null; a content array still makes it a message.
			name: "treats an untyped output item as a message",
			output: [
				{ type: "reasoning", content: [{ type: "output_text", text: "Considering." }] },
				{ content: msg(LATEST).content },
			],
			answer: LATEST,
		},
		{
			name: "treats a null item type as a message",
			output: [
				{ type: "reasoning", content: [{ type: "output_text", text: "Considering." }] },
				msg(LATEST, { type: null }),
			],
			answer: LATEST,
		},
		{
			name: "uses aggregate text when untyped tool items have no content array",
			output_text: LATEST,
			output: [
				{ action: { type: "search", query: "Bun latest release" } },
				{ type: null, action: { type: "search", query: "Bun changelog" }, content: { text: "Search metadata." } },
			],
			answer: LATEST,
		},
		{
			name: "ignores commentary phases on non-message output items",
			output_text: LATEST,
			output: [
				{ type: "reasoning", phase: "commentary" },
				{ phase: "commentary", action: { type: "search", query: "Bun latest release" } },
				{ type: null, phase: "commentary", content: { text: "Tool metadata." } },
			],
			answer: LATEST,
		},
		{
			name: "does not treat non-citation annotations as evidence of substance",
			output: [
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "Checking the changelog now.",
							annotations: [{ type: "other_metadata" }],
						},
					],
				},
				msg(LATEST),
			],
			answer: LATEST,
		},
		{
			name: "honors explicit phases over citation, length, and last-message heuristics",
			output: [
				{
					type: "message",
					phase: "commentary",
					content: [
						{ text: "Searching the release notes. ".repeat(20), annotations: [citation("https://bun.sh")] },
					],
				},
				msg("First finding.", { phase: "final_answer" }),
				msg("Second finding.", { phase: "final_answer" }),
				msg("Finishing the search.", { phase: "commentary" }),
			],
			answer: "First finding.\nSecond finding.",
		},
		{
			name: "excludes unphased narration when an explicit final answer exists",
			output: [msg("Searching the release notes. ".repeat(20)), msg("The answer is 42.", { phase: "final_answer" })],
			answer: "The answer is 42.",
		},
		{
			// Unknown phase strings must not strand a message outside both branches (old behavior: 502).
			name: "treats unrecognized phase values as unphased",
			output: [
				{
					type: "message",
					phase: "starting",
					content: [
						{ type: "output_text", text: "Bun 1.3.12 is documented.", annotations: [citation("https://bun.sh")] },
					],
				},
				msg("I'll check.", { phase: "wip" }),
				msg("Second finding.", { phase: "done" }),
			],
			answer: "Bun 1.3.12 is documented.\nSecond finding.",
		},
		{
			name: "prefers phased messages over the aggregate output_text",
			output_text: "I'll search for it. The answer is 42.",
			output: [
				msg("I'll search for it.", { phase: "commentary" }),
				msg("The answer is 42.", { phase: "final_answer" }),
			],
			answer: "The answer is 42.",
		},
		{
			name: "keeps an explicit final answer followed by an empty final item",
			output: [msg(LATEST, { phase: "final_answer" }), { type: "message", phase: "final_answer", content: [] }],
			answer: LATEST,
		},
	])("$name", async ({ output, output_text, answer }) => {
		expect((await search(output, output_text)).answer).toBe(answer);
	});

	it.each<{ name: string; output: unknown[]; has: string[]; lacks: string[] }>([
		{
			name: "keeps an earlier message that carries citations and drops its narration",
			output: [
				msg("I'll check the changelog."),
				{
					type: "message",
					content: [{ type: "output_text", text: "The changelog records 1.3.12.", annotations: [citation()] }],
				},
				msg("Summarizing now."),
			],
			has: ["The changelog records 1.3.12.", "Summarizing now."],
			lacks: ["I'll check the changelog."],
		},
		{
			name: "treats message-level url_citation annotations as substance",
			output: [msg("The changelog records 1.3.12.", { annotations: [citation()] }), msg("Summarizing now.")],
			has: ["The changelog records 1.3.12.", "Summarizing now."],
			lacks: [],
		},
		{
			name: "keeps an earlier message at exactly the narration threshold and drops one below it",
			output: [msg("B".repeat(300)), msg("C".repeat(299)), msg("Done.")],
			has: ["B".repeat(300), "Done."],
			lacks: ["C".repeat(299)],
		},
		{
			// 160 + 140 = 300 exactly, no separator counted; 150 + 149 = 299 falls one short.
			name: "measures the threshold on a message's combined parts without separators",
			output: [
				msg("Searching the release notes."),
				msg(["D".repeat(160), "E".repeat(140)]),
				msg(["F".repeat(150), "G".repeat(149)]),
				msg("Done."),
			],
			has: ["E".repeat(140), "Done."],
			lacks: ["F".repeat(150), "Searching the release notes."],
		},
		{
			name: "keeps every part of the final message, not just its last part",
			output: [msg(NARRATION), msg(["The answer is Bun 1.3.12.", "See the blog post for details."])],
			has: ["The answer is Bun 1.3.12.", "See the blog post for details."],
			lacks: [NARRATION],
		},
	])("$name", async ({ output, has, lacks }) => {
		const { answer } = await search(output);
		for (const text of has) expect(answer).toContain(text);
		for (const text of lacks) expect(answer).not.toContain(text);
	});

	it.each([
		["content-part", ""],
		["message", " \t\n "],
	])("drops narration with a blank %s citation URL", async (location, url) => {
		const annotations = [{ type: "url_citation", url }];
		const narration = {
			type: "message",
			annotations: location === "message" ? annotations : undefined,
			content: [
				{
					type: "output_text",
					text: "Checking now.",
					annotations: location === "message" ? undefined : annotations,
				},
			],
		};
		const response = await search([narration, msg(LATEST)]);
		expect(response.answer).toBe(LATEST);
		expect(response.sources).toEqual([]);
	});

	it.each<{ name: string; output: unknown[]; output_text: string }>([
		...[{ type: "message", content: [] }, { type: "message" }, { content: [] }].map(last => ({
			name: `does not promote earlier text after an empty final message ${JSON.stringify(last)}`,
			output_text: "Earlier text that must not be restored.",
			output: [msg("A".repeat(400)), msg(NARRATION), last],
		})),
		{
			name: "does not promote unphased narration when the last message is commentary",
			output_text: "I'll check. Still checking.",
			output: [msg("I'll check."), msg("Still checking.", { phase: "commentary" })],
		},
		{
			// The aggregate mixes tagged commentary in; an empty phased final must not restore it.
			name: "does not fall back to the aggregate when commentary precedes an empty final answer",
			output_text: "I'll search for it. ",
			output: [
				msg("I'll search for it.", { phase: "commentary" }),
				{ type: "message", phase: "final_answer", content: [] },
			],
		},
		{
			name: "does not fall back to the aggregate when unphased narration precedes an empty final item",
			output_text: "I'll search for it. ",
			output: [msg("I'll search for it."), { type: "message", phase: "final_answer", content: [] }],
		},
	])("$name", async ({ output, output_text }) => {
		await expect(search(output, output_text)).rejects.toMatchObject({ provider: "xai", status: 502 });
	});
});

describe("XAI_BASE_URL", () => {
	it("redirects a model on the bundled xAI endpoint but keeps a custom model baseUrl", async () => {
		Bun.env.XAI_BASE_URL = `${ENV_BASE_URL}/`;
		const answer = { id: "resp-env", model: SELECTED_MODEL_ID, output_text: "Answer." };
		const bundled = capture(answer);
		await searchXAI(params(bundled.fetch, { model: { ...model, baseUrl: BUNDLED_BASE_URL } }));
		expect(bundled.seen.url).toBe(`${ENV_BASE_URL}/responses`);
		const custom = capture(answer);
		await searchXAI(params(custom.fetch));
		expect(custom.seen.url).toBe(`${SELECTED_BASE_URL}/responses`);
	});
});

describe("XAI_BASE_URL credential routing agrees across chat, images, and search", () => {
	// xAI OAuth access tokens are JWTs; the signature is irrelevant to routing.
	const OAUTH_ACCESS_TOKEN = [
		Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
		Buffer.from(JSON.stringify({ sub: "xai-user", exp: 4_102_444_800 })).toString("base64url"),
		"signature",
	].join(".");

	it.each<{
		name: string;
		provider: "xai" | "xai-oauth";
		bearer: string;
		origin?: "oauth" | "env";
		commandBacked?: boolean;
		expected: string;
	}>([
		{
			name: "stored xai-oauth OAuth token stays on the bundled endpoint",
			provider: "xai-oauth",
			bearer: OAUTH_ACCESS_TOKEN,
			origin: "oauth",
			expected: BUNDLED_BASE_URL,
		},
		{
			name: "XAI_OAUTH_TOKEN access token stays on the bundled endpoint",
			provider: "xai-oauth",
			bearer: OAUTH_ACCESS_TOKEN,
			origin: "env",
			expected: BUNDLED_BASE_URL,
		},
		{
			name: "xai-oauth API key follows the override",
			provider: "xai-oauth",
			bearer: "xai-api-key",
			expected: ENV_BASE_URL,
		},
		{
			name: "command-backed xai-oauth key follows the override",
			provider: "xai-oauth",
			bearer: "xai-command-key",
			origin: "oauth",
			commandBacked: true,
			expected: ENV_BASE_URL,
		},
		{ name: "xai API key follows the override", provider: "xai", bearer: "xai-api-key", expected: ENV_BASE_URL },
	])("$name", async ({ provider, bearer, origin, commandBacked, expected }) => {
		Bun.env.XAI_BASE_URL = `${ENV_BASE_URL}/`;
		const xaiModel = { ...model, provider, baseUrl: BUNDLED_BASE_URL };
		const chat = resolveOpenAIRequestSetup(xaiModel, { apiKey: bearer, messages: [] }).baseUrl;
		const images = capture({ data: [{ b64_json: "aGVsbG8=", media_type: "image/png" }] });
		await generateOpenAIImage(
			{ ...xaiModel, id: "grok-imagine-image" },
			{ prompt: "a cat" },
			{ apiKey: bearer, fetch: images.fetch },
		);

		const routingAuth = createInMemoryAuthStorage();
		try {
			routingAuth.keys.setRuntime(provider, bearer);
			if (origin) vi.spyOn(routingAuth.keys, "source").mockReturnValue({ kind: origin, concrete: true });
			const registry = new ModelRegistry(routingAuth, undefined, {
				ignoreLocalModelConfig: true,
				cacheDbPath: ":memory:",
			});
			if (commandBacked) vi.spyOn(registry, "hasCommandBackedApiKey").mockReturnValue(true);
			const searched = capture({ id: "resp-routing", model: SELECTED_MODEL_ID, output_text: "Answer." });
			await searchXAI(
				params(searched.fetch, { model: xaiModel, authStorage: routingAuth, modelRegistry: registry }),
			);
			expect({ chat, images: images.seen.url, search: searched.seen.url }).toEqual({
				chat: expected,
				images: `${expected}/images/generations`,
				search: `${expected}/responses`,
			});
		} finally {
			routingAuth.close();
		}
	});
});
