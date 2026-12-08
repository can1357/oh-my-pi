import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { completeSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, FetchImpl, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { textEvents } from "./helpers/tai10-anthropic";
import { testModel, userMessage } from "./helpers/uai7";

const betaHeader = "context-management-2025-06-27";
const model = (overrides: Partial<ModelSpec<"anthropic-messages">> = {}) =>
	testModel({
		id: "claude-haiku-4-5",
		api: "anthropic-messages",
		provider: "custom-anthropic-proxy",
		baseUrl: "https://models.example.test",
		reasoning: true,
		...overrides,
	});
type WireBody = { context_management?: unknown; thinking?: { type?: string } };

function requests(respond: () => Response) {
	const sent: { beta: string[]; body: WireBody }[] = [];
	const fetch: FetchImpl = async (_url, init) => {
		const beta = new Headers(init?.headers).get("anthropic-beta") ?? "";
		const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body);
		sent.push({ beta: beta.split(",").map(token => token.trim()), body: JSON.parse(body) });
		return respond();
	};
	return { fetch, sent };
}

// The Zen proxy rejects context_management as an unrecognized field.
it.each([
	["default", "test-key", {}, true],
	["opted-out API key", "test-key", { compat: { supportsContextManagement: false } }, false],
	["opted-out OAuth", "sk-ant-oat-test", { compat: { supportsContextManagement: false } }, false],
	["Zen", "sk-zen-test", { provider: "opencode-zen", baseUrl: "https://opencode.ai/zen/v1" }, false],
] as const)(
	"controls context-management fields and beta without disabling budget thinking: %s",
	async (_case, apiKey, spec, enabled) => {
		const { fetch, sent } = requests(() =>
			Response.json(
				{ type: "error", error: { type: "invalid_request_error", message: "captured" } },
				{ status: 400 },
			),
		);
		await streamAnthropic(
			model(spec),
			{ messages: [userMessage("continue")] },
			{ apiKey, thinkingEnabled: true, fetch },
		).result();
		expect(sent[0]?.body.thinking?.type).toBe("enabled");
		expect(sent[0]?.body.context_management !== undefined).toBe(enabled);
		expect(sent[0]?.beta.includes(betaHeader)).toBe(enabled);
	},
);

function textTurnResponse(): Response {
	const body = textEvents("ok")
		.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
		.join("");
	return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

describe("Anthropic context management beta", () => {
	// Models that bind signed thinking to the prompt prefix send a thinking-off
	// request as adaptive thinking with a block binding, and with it
	// `clear_thinking`, when they cannot send `disabled`: Opus 5.5 never can,
	// Haiku 5.5 cannot once the conversation has changed effort. Anthropic
	// refuses the edit without its beta: 400 "context_management: Extra inputs
	// are not permitted".
	it.each([
		["Opus 5.5 on its first turn", "claude-opus-5-5", [undefined]],
		["Haiku 5.5 after an effort change", "claude-haiku-5-5", [Effort.High, Effort.Medium, undefined]],
	] as const)("sends the beta with clear_thinking on a thinking-off request: %s", async (_case, id, levels) => {
		const model = testModel({
			id,
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			maxTokens: 64_000,
		} as ModelSpec<"anthropic-messages">);
		const { fetch, sent } = requests(textTurnResponse);
		const context: Context = { systemPrompt: [], messages: [] };
		for (const reasoning of levels) {
			context.messages.push(userMessage("continue"));
			const reply = await completeSimple(model, context, {
				apiKey: "sk-ant-api03-test",
				reasoning,
				fetch,
			});
			expect(reply.stopReason).toBe("stop");
			context.messages.push(reply);
		}

		const thinkingOff = sent.at(-1);
		expect(sent).toHaveLength(levels.length);
		expect(thinkingOff?.body.thinking?.type).toBe("adaptive");
		expect(thinkingOff?.body.context_management).toEqual({
			edits: [{ type: "clear_thinking_20251015", keep: "all" }],
		});
		expect(thinkingOff?.beta).toContain(betaHeader);
	});
});
