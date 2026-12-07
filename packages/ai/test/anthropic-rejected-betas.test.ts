import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { parseRejectedAnthropicBetas } from "@oh-my-pi/pi-ai/providers/anthropic-headers";
import type { MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { Context, FetchImpl, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withOfficialAnthropicEndpoint } from "./helpers";

withOfficialAnthropicEndpoint();

const MODEL = buildModel({
	id: "claude-sonnet-4-6",
	name: "Claude Sonnet 4.6",
	api: "anthropic-messages",
	provider: "anthropic-wif",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

const CONTEXT: Context = {
	messages: [{ role: "user", content: "Reply with ok", timestamp: 1 }],
	tools: [{ name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} } }],
};

function okSse(text = "ok"): Response {
	const events = [
		{ type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10, output_tokens: 1 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 10, output_tokens: 2 } },
		{ type: "message_stop" },
	];
	const body = `${events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
	return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function rejectedBeta400(betas: string[]): Response {
	const list = betas.map(beta => `\`${beta}\``).join(", ");
	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: `Unexpected value(s) ${list} for the \`anthropic-beta\` header. Please consult our documentation at platform.claude.com/docs or try again without the header.`,
			},
		}),
		{ status: 400, headers: { "Content-Type": "application/json" } },
	);
}

describe("parseRejectedAnthropicBetas", () => {
	it("extracts multiple backtick-quoted beta values", () => {
		const msg =
			'400 {"type":"error","error":{"type":"invalid_request_error","message":"Unexpected value(s) `resumption-2026-10-08`, `tool-provenance-2026-10-26` for the `anthropic-beta` header. Please consult our documentation at platform.claude.com/docs or try again without the header."}}';
		expect(parseRejectedAnthropicBetas(msg)).toEqual(["resumption-2026-10-08", "tool-provenance-2026-10-26"]);
	});

	it("extracts a single beta value", () => {
		const msg =
			"Unexpected value(s) `tool-provenance-2026-10-26` for the `anthropic-beta` header. Please consult our documentation.";
		expect(parseRejectedAnthropicBetas(msg)).toEqual(["tool-provenance-2026-10-26"]);
	});

	it("returns empty array for unrelated 400 errors", () => {
		expect(parseRejectedAnthropicBetas("400 max_tokens: must be less than 128000")).toEqual([]);
	});
});

describe("Anthropic rejected beta header fallback", () => {
	it("strips all rejected betas in one retry and remembers them for later turns in the session", async () => {
		const sent: Array<{ body: MessageCreateParams; betas: string[] }> = [];
		const replies = [
			() => rejectedBeta400(["resumption-2026-10-08", "tool-provenance-2026-10-26"]),
			() => okSse("first"),
			() => okSse("second"),
		];
		const fetch: FetchImpl = async (_input, init) => {
			const body = JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams;
			const rawBetas = new Headers(init?.headers).get("anthropic-beta") ?? "";
			sent.push({
				body,
				betas: rawBetas
					.split(",")
					.map(b => b.trim())
					.filter(Boolean),
			});
			const reply = replies[sent.length - 1];
			if (!reply) throw new Error(`unexpected request #${sent.length}`);
			return reply();
		};

		const sessionState = new Map<string, ProviderSessionState>();
		const first = await streamAnthropic(MODEL, CONTEXT, {
			apiKey: "sk-ant-oat01-wif-token",
			sessionId: "wif-sess",
			providerSessionState: sessionState,
			fetch,
		}).result();

		expect(first.stopReason).toBe("stop");
		expect(sent).toHaveLength(2);
		expect(sent[0].betas).toContain("resumption-2026-10-08");
		expect(sent[0].betas).toContain("tool-provenance-2026-10-26");
		expect(sent[0].body.resumption).toEqual({ type: "enabled" });

		expect(sent[1].betas).not.toContain("resumption-2026-10-08");
		expect(sent[1].betas).not.toContain("tool-provenance-2026-10-26");
		expect(sent[1].betas).toContain("oauth-2025-04-20");
		expect(sent[1].body.resumption).toBeUndefined();

		const second = await streamAnthropic(MODEL, CONTEXT, {
			apiKey: "sk-ant-oat01-wif-token",
			sessionId: "wif-sess",
			providerSessionState: sessionState,
			fetch,
		}).result();

		expect(second.stopReason).toBe("stop");
		expect(sent).toHaveLength(3);
		expect(sent[2].betas).not.toContain("resumption-2026-10-08");
		expect(sent[2].betas).not.toContain("tool-provenance-2026-10-26");
		expect(sent[2].body.resumption).toBeUndefined();
	});

	it("never strips oauth-2025-04-20 and does not loop if the same beta keeps failing", async () => {
		let calls = 0;
		const fetch: FetchImpl = async () => {
			calls++;
			return rejectedBeta400(["oauth-2025-04-20"]);
		};

		const result = await streamAnthropic(MODEL, CONTEXT, {
			apiKey: "sk-ant-oat01-wif-token",
			sessionId: "wif-sess-2",
			fetch,
		}).result();

		expect(result.stopReason).toBe("error");
		expect(calls).toBe(1);
	});
});
