import { describe, expect, it } from "bun:test";
import { resetAccountScopedProviderSessionState } from "@oh-my-pi/pi-ai/provider-session-state";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { Context, FetchImpl, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withOfficialAnthropicEndpoint } from "./helpers";

withOfficialAnthropicEndpoint();

const RESUMPTION_BETA = "resumption-2026-10-08";

const MODEL = buildModel({
	id: "claude-sonnet-4-6",
	name: "Claude Sonnet 4.6",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

const CONTEXT: Context = {
	messages: [{ role: "user", content: "Look it up", timestamp: 1 }],
	tools: [{ name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } }],
};

type Event = Record<string, unknown>;

function sse(events: Event[], headers: Record<string, string> = {}): Response {
	const body = `${events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
	return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream", ...headers } });
}

const start = (id: string): Event => ({
	type: "message_start",
	message: { id, usage: { input_tokens: 10, output_tokens: 1 } },
});
const textStart = (index: number): Event => ({
	type: "content_block_start",
	index,
	content_block: { type: "text", text: "" },
});
const text = (index: number, value: string, replayed?: true): Event => ({
	type: "content_block_delta",
	index,
	delta: { type: "text_delta", text: value },
	...(replayed && { replayed }),
});
const stop = (index: number, incomplete?: true): Event => ({
	type: "content_block_stop",
	index,
	...(incomplete && { incomplete }),
});
const paused = (outputTokens: number, token?: string): Event => ({
	type: "message_delta",
	delta: {
		stop_reason: "max_tokens",
		stop_details: token ? { type: "max_tokens", resumption: { type: "available", token } } : null,
	},
	usage: { input_tokens: 10, output_tokens: outputTokens },
});

/** The first reply: one finished text block, then a block the pause cuts. */
const PAUSED_REPLY = [
	start("msg_1"),
	textStart(0),
	text(0, "Intro."),
	stop(0),
	textStart(1),
	text(1, "Hello "),
	stop(1, true),
];

function endpoint(replies: Array<(body: MessageCreateParams) => Response>) {
	const sent: Array<{ body: MessageCreateParams; betas: string }> = [];
	const fetch: FetchImpl = async (_input, init) => {
		const body = JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams;
		sent.push({ body, betas: new Headers(init?.headers).get("anthropic-beta") ?? "" });
		const reply = replies[sent.length - 1];
		if (!reply) throw new Error(`unexpected request #${sent.length}`);
		return reply(body);
	};
	return { fetch, sent };
}

const oauth = (fetch: FetchImpl) =>
	streamAnthropic(MODEL, CONTEXT, { apiKey: "sk-ant-oat01-test", isOAuth: true, sessionId: "sess", fetch }).result();

describe("Anthropic reply resumption", () => {
	it("continues a paused reply into the same assistant message", async () => {
		const { fetch, sent } = endpoint([
			() => sse([...PAUSED_REPLY, paused(5, "tok-1"), { type: "message_stop" }]),
			() =>
				sse([
					start("msg_2"),
					// The continuation re-opens the cut block and replays what was delivered.
					textStart(0),
					text(0, "Hello ", true),
					text(0, "world"),
					stop(0),
					{
						type: "content_block_start",
						index: 1,
						content_block: { type: "tool_use", id: "toolu_1", name: "lookup", input: {} },
					},
					{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
					stop(1),
					{
						type: "message_delta",
						delta: { stop_reason: "tool_use" },
						usage: { input_tokens: 10, output_tokens: 7 },
					},
					{ type: "message_stop" },
				]),
		]);

		const message = await oauth(fetch);

		expect(sent[0].body.resumption).toEqual({ type: "enabled" });
		expect(sent[0].betas).toContain(RESUMPTION_BETA);
		expect(sent[1].body.resumption).toEqual({ type: "enabled", token: "tok-1" });
		// Only finished blocks go back as the prefill; the server continues the cut one.
		expect(sent[1].body.messages.at(-1)).toEqual({ role: "assistant", content: [{ type: "text", text: "Intro." }] });
		expect(message.stopReason).toBe("toolUse");
		expect(message.content.map(block => (block.type === "text" ? block.text : block.type))).toEqual([
			"Intro.",
			"Hello world",
			"toolCall",
		]);
		expect(message.usage.output).toBe(12);
		expect(message.responseId).toBe("msg_2");
	});

	it("ends at the pause when the continuation fails", async () => {
		const { fetch } = endpoint([
			() => sse([...PAUSED_REPLY, paused(5, "tok-1"), { type: "message_stop" }]),
			() =>
				new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "boom" } }), {
					status: 500,
				}),
		]);

		const message = await oauth(fetch);

		expect(message.stopReason).toBe("length");
		expect(message.errorMessage).toBeUndefined();
		expect(message.content.map(block => (block.type === "text" ? block.text : block.type))).toEqual([
			"Intro.",
			"Hello ",
		]);
	});

	it("ends at the pause when the server offers no token", async () => {
		const { fetch, sent } = endpoint([() => sse([...PAUSED_REPLY, paused(5), { type: "message_stop" }])]);

		const message = await oauth(fetch);

		expect(sent).toHaveLength(1);
		expect(message.stopReason).toBe("length");
		expect(message.usage.output).toBe(5);
	});

	it("opts out after the endpoint rejects resumption", async () => {
		const rejection = () =>
			new Response(
				JSON.stringify({
					type: "error",
					error: { type: "invalid_request_error", message: "resumption: Extra inputs are not permitted" },
				}),
				{ status: 400 },
			);
		const done = () =>
			sse([
				start("msg_1"),
				textStart(0),
				text(0, "ok"),
				stop(0),
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn" },
					usage: { input_tokens: 10, output_tokens: 1 },
				},
				{ type: "message_stop" },
			]);
		const { fetch, sent } = endpoint([rejection, done]);

		const message = await oauth(fetch);

		expect(message.stopReason).toBe("stop");
		expect(sent[1].body.resumption).toBeUndefined();
		expect(sent[1].betas).not.toContain(RESUMPTION_BETA);
	});

	it("withholds the betas a 400 names as unexpected until the credential rotates", async () => {
		const refused = ["resumption-2026-10-08", "tool-provenance-2026-10-26", "cache-diagnosis-2026-04-07"];
		const rejection = (betas: string) => {
			const named = [...refused, "oauth-2025-04-20"].filter(beta => betas.includes(beta));
			return new Response(
				JSON.stringify({
					type: "error",
					error: {
						type: "invalid_request_error",
						message: `Unexpected value(s) ${named.map(beta => `\`${beta}\``).join(", ")} for the \`anthropic-beta\` header. Please consult our documentation at platform.claude.com/docs or try again without the header.`,
					},
				}),
				{ status: 400 },
			);
		};
		const done = () =>
			sse([
				start("msg_1"),
				textStart(0),
				text(0, "ok"),
				stop(0),
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn" },
					usage: { input_tokens: 10, output_tokens: 1 },
				},
				{ type: "message_stop" },
			]);
		const states = new Map<string, ProviderSessionState>();
		const sent: Array<{ body: MessageCreateParams; betas: string }> = [];
		// Refuses any request carrying a refused beta, the way the WIF-token endpoint does.
		const fetch: FetchImpl = async (_input, init) => {
			const body = JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams;
			const betas = new Headers(init?.headers).get("anthropic-beta") ?? "";
			sent.push({ body, betas });
			return refused.some(beta => betas.includes(beta)) ? rejection(betas) : done();
		};
		const turn = () =>
			streamAnthropic(MODEL, CONTEXT, {
				apiKey: "sk-ant-oat01-test",
				isOAuth: true,
				sessionId: "sess",
				providerSessionState: states,
				fetch,
			}).result();

		const first = await turn();

		expect(first.stopReason).toBe("stop");
		expect(sent).toHaveLength(2);
		expect(sent[0].body.diagnostics).toBeDefined();
		const retry = sent[1];
		for (const beta of refused) expect(retry.betas).not.toContain(beta);
		expect(retry.betas).toContain("oauth-2025-04-20");
		expect(retry.body.resumption).toBeUndefined();
		expect(retry.body.diagnostics).toBeUndefined();

		// The next turn starts without them instead of re-paying the 400.
		await turn();
		expect(sent).toHaveLength(3);
		for (const beta of refused) expect(sent[2].betas).not.toContain(beta);

		// Another account may accept them: a credential switch re-probes.
		resetAccountScopedProviderSessionState(states);
		await turn();
		expect(sent).toHaveLength(5);
		expect(sent[3].betas).toContain("tool-provenance-2026-10-26");
	});

	it("never opts API-key requests in", async () => {
		const { fetch, sent } = endpoint([() => sse([...PAUSED_REPLY, paused(5, "tok-1"), { type: "message_stop" }])]);

		await streamAnthropic(MODEL, CONTEXT, { apiKey: "sk-ant-api-test", sessionId: "sess", fetch }).result();

		expect(sent).toHaveLength(1);
		expect(sent[0].body.resumption).toBeUndefined();
		expect(sent[0].betas).not.toContain(RESUMPTION_BETA);
	});
});
