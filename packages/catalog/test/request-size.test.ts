import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	resolveImageCountBudget,
	resolveInlineImageByteBudget,
	resolveRequestBodyByteLimit,
} from "@oh-my-pi/pi-catalog/compat/request-size";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { CODEX_BASE_URL } from "@oh-my-pi/pi-catalog/wire/codex";
import { spec } from "./helpers/ucatalog2";

const ANTHROPIC_API = "https://api.anthropic.com";
const XAI_URL = "https://api.x.ai/v1";
const CURSOR_URL = "https://api2.cursor.sh";

/** The configured endpoint's classification; request-time env reroutes are pi-ai's to apply. */
const configuredOfficial = (model: Model) =>
	!!model.compat && "officialEndpoint" in model.compat && model.compat.officialEndpoint === true;
/** Image, byte, and body budgets for a spec-built image model (budgets come from the KDL rules). */
function budgets(provider: string, api: Api, baseUrl: string, id: string) {
	const model = buildModel(
		spec(api, provider, id, { baseUrl, reasoning: true, input: ["text", "image"], contextWindow: 1_000_000 }),
	);
	const official = configuredOfficial(model);
	return {
		official,
		images: resolveImageCountBudget(model, official),
		bytes: resolveInlineImageByteBudget(model, official),
		body: resolveRequestBodyByteLimit(model, official),
	};
}
const anthropic = (id: string, baseUrl = ANTHROPIC_API) => budgets("anthropic", "anthropic-messages", baseUrl, id);
const codex = (baseUrl = CODEX_BASE_URL) => budgets("openai-codex", "openai-codex-responses", baseUrl, "gpt-6.1-sol");

describe("image-count-budget", () => {
	test.each([
		["claude-opus-4-5", 100],
		["claude-haiku-4-5", 100],
		["claude-opus-45", 100],
		["claude-opus-4-6", 600],
		["claude-opus-46", 600],
		["claude-opus-5-5", 600],
	] as const)(
		"the Anthropic API allows %s %d images: 100 before Claude 4.6, collapsed revisions included",
		(id, images) => {
			expect(anthropic(id).images).toBe(images);
		},
	);

	test.each([
		["anthropic", "claude-opus-5-5", 600, 90, "anthropic-messages", ANTHROPIC_API],
		["anthropic", "claude-opus-4-5", 100, 90, "anthropic-messages", ANTHROPIC_API],
		["openai-codex", "gpt-6.1-sol", 2000, 200, "openai-codex-responses", CODEX_BASE_URL],
	] as const)(
		"%s %s allows %d images officially and %d through a custom baseUrl",
		(provider, id, official, custom, api, url) => {
			const at = (baseUrl: string) => budgets(provider, api, baseUrl, id).images;
			expect([url, "", `${url}/`, "https://llm-proxy.example/v1"].map(at)).toEqual([
				official,
				official,
				official,
				custom,
			]);
		},
	);

	test.each([
		["openai", "openai-responses", "https://api.openai.com/v1", "gpt-5.5", 200],
		[
			"amazon-bedrock",
			"bedrock-converse-stream",
			"https://bedrock-runtime.us-east-1.amazonaws.com",
			"us.anthropic.claude-opus-5-5",
			90,
		],
		["openrouter", "openrouter", "https://openrouter.ai/api/v1", "anthropic/claude-opus-5.5", 90],
		["xai-oauth", "openai-responses", XAI_URL, "grok-4.7", 60],
		["xai", "openai-responses", XAI_URL, "grok-4.6", 60],
		["cursor", "cursor-agent", CURSOR_URL, "gpt-5.5", 60],
		// Claude on Cursor, and Cursor's default route, carry Claude's 20-image many-image limit.
		["cursor", "cursor-agent", CURSOR_URL, "claude-opus-5-high", 20],
		["cursor", "cursor-agent", CURSOR_URL, "claude-4.5-sonnet", 20],
		["cursor", "cursor-agent", CURSOR_URL, "default", 20],
		["ramp", "anthropic-messages", ANTHROPIC_API, "claude-opus-5-5", undefined],
	] as const)("%s %s/%s carries %p images", (provider, api, baseUrl, id, images) => {
		expect(budgets(provider, api, baseUrl, id).images).toBe(images);
	});

	test("a custom api on MiniMax gets the official Messages count only when its wireApi names that wire", () => {
		const images = (wireApi?: Api) =>
			resolveImageCountBudget(
				buildModel(
					spec("acme-relay-api", "minimax", "MiniMax-M4", {
						baseUrl: "https://api.minimax.io/anthropic",
						wireApi,
					}),
				),
				true,
			);
		expect(images()).toBeUndefined();
		expect(images("anthropic-messages")).toBe(200);
	});
});

describe("inline-image-byte-budget", () => {
	test("the Anthropic API carries 120 MB of images under its 128 MB body; a custom baseUrl carries neither", () => {
		expect(anthropic("claude-opus-5-5")).toMatchObject({ official: true, bytes: 120_000_000, body: 128_000_000 });
		expect(anthropic("claude-opus-5-5", "https://anthropic-proxy.example")).toMatchObject({
			official: false,
			bytes: undefined,
			body: undefined,
		});
	});

	test("the Codex backend, including its /codex paths, carries 24 MB; a rerouted Codex baseUrl carries none", () => {
		for (const baseUrl of [
			CODEX_BASE_URL,
			"https://chatgpt.com/backend-api/",
			`${CODEX_BASE_URL}/codex`,
			`${CODEX_BASE_URL}/codex/responses/`,
		]) {
			expect(codex(baseUrl)).toMatchObject({ official: true, images: 2000, bytes: 24_000_000 });
		}
		expect(codex("https://codex-proxy.example/backend-api")).toMatchObject({ official: false, bytes: undefined });
		expect(codex("https://chatgpt.com/backend-api-proxy").official).toBe(false);
	});

	test("a custom api on the Anthropic API carries that wire's budgets only when its wireApi names it", () => {
		const relay = (wireApi?: Api) => {
			const model = buildModel(
				spec("acme-relay-api", "anthropic", "claude-opus-5-5", { baseUrl: ANTHROPIC_API, wireApi }),
			);
			return [resolveInlineImageByteBudget(model, true), resolveRequestBodyByteLimit(model, true)];
		};
		expect(relay()).toEqual([undefined, undefined]);
		expect(relay("anthropic-messages")).toEqual([120_000_000, 128_000_000]);
		expect(relay()).toEqual([undefined, undefined]);
	});
});
