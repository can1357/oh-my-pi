import { describe, expect, it } from "bun:test";
import { type AnthropicOptions, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AnthropicCompat, Context, Model } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const BINDING_BETA = "thinking-binding-controls-2026-08-01";
const CF_BASE = "https://gateway.ai.cloudflare.com/v1/account-id/my-gateway/anthropic";

type Provider = "anthropic" | "cloudflare-ai-gateway" | "google-vertex";

/** Rule-only compat axes layer onto the resolved compat, as a KDL route rule would. */
function model(
	id: string,
	compat: AnthropicCompat = {},
	provider: Provider = "anthropic",
): Model<"anthropic-messages"> {
	const baseUrl = provider === "anthropic" ? "https://api.anthropic.com" : CF_BASE;
	const built = testModel("anthropic-messages", provider, id, {
		baseUrl,
		contextWindow: 1_000_000,
		maxTokens: 128_000,
	});
	return { ...built, compat: { ...built.compat, ...compat } };
}

/** A thinking-led tool round trip, then a new user turn. */
function thinkingLedHistory(id: string): Context {
	return {
		messages: [
			{ role: "user", content: "Read probe.txt.", timestamp: 1 },
			assistantMessage(
				[
					{ type: "thinking", thinking: "Read it.", thinkingSignature: "sig" },
					{ type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "probe.txt" } },
				],
				{ model: id },
			),
			toolResultMessage("toolu_1", "nonce"),
		],
		tools: [{ name: "read", description: "Read a file.", parameters: { type: "object", properties: {} } }],
	};
}

interface Captured {
	body: {
		thinking?: { type: string; block_binding?: unknown };
		output_config?: { effort?: string };
		messages: Array<{ role: string; content: string | Array<{ type: string }> }>;
		anthropic_beta?: string[];
	};
	beta: string;
}

const hello = (content = "hello"): Context => ({ messages: [{ role: "user", content, timestamp: 1 }] });

/** First request as sent at the fetch boundary (answered with a 400). */
async function request(target: Model<"anthropic-messages">, context: Context, options: AnthropicOptions = {}) {
	let captured: Captured | undefined;
	await streamAnthropic(target, context, {
		apiKey: "sk-ant-api-test",
		thinkingEnabled: options.reasoning !== undefined,
		...options,
		fetch: async (_url, init) => {
			captured ??= {
				body: JSON.parse(String(init?.body)),
				beta: new Headers(init?.headers).get("anthropic-beta") ?? "",
			};
			return Response.json({ error: { type: "invalid_request_error", message: "captured" } }, { status: 400 });
		},
	}).result();
	if (!captured) throw new Error("expected a captured request");
	return captured;
}

const assistantBlockTypes = ({ body }: Captured) =>
	body.messages
		.filter(message => message.role === "assistant")
		.flatMap(message => (Array.isArray(message.content) ? message.content.map(block => block.type) : []));

describe("Anthropic disabled-thinking compat", () => {
	it.each([
		[{ disabledThinking: "between-tools", betweenToolsEffort: "high" }, "high"],
		[{ betweenToolsEffort: "medium" }, "medium"],
	] as const)("sends between_tools with the pinned effort for %p", async (compat, effort) => {
		const { body } = await request(model("claude-sonnet-5-5", compat), thinkingLedHistory("claude-sonnet-5-5"));
		expect(body.thinking).toEqual({ type: "between_tools" });
		expect(body.output_config?.effort).toBe(effort);
	});

	it.each([
		[true, ["tool_use"]],
		[false, ["thinking", "tool_use"]],
	] as const)("disabled turns with stripThinkingHistory=%p replay %p", async (strip, types) => {
		const compat: AnthropicCompat = {
			disabledThinking: "disabled",
			...(strip ? { stripThinkingHistory: true } : {}),
		};
		const captured = await request(model("claude-opus-4-8", compat), thinkingLedHistory("claude-opus-4-8"));
		expect(captured.body.thinking).toEqual({ type: "disabled" });
		expect(assistantBlockTypes(captured)).toEqual([...types]);
	});
});

describe("Anthropic thinking-binding beta follows block_binding", () => {
	it.each([
		["anthropic", "claude-haiku-5-5"],
		["cloudflare-ai-gateway", "claude-haiku-5-5"],
		["anthropic", "claude-sonnet-5-5"],
		["cloudflare-ai-gateway", "claude-sonnet-5-5"],
	] as const)("%s %s Off, then Off after an xhigh turn", async (provider, id) => {
		const target = model(id, {}, provider);
		const haiku = id === "claude-haiku-5-5";
		const off = await request(target, hello("q0"));
		expect(off.body.thinking).toEqual({ type: haiku ? "disabled" : "between_tools" });
		expect(off.beta).not.toContain(BINDING_BETA);

		const controller = new AbortController();
		controller.abort();
		const first = await streamAnthropic(target, hello("q0"), {
			apiKey: "sk-ant-api-test",
			signal: controller.signal,
			thinkingEnabled: true,
			reasoning: Effort.XHigh,
		}).result();
		const fallback = await request(target, {
			messages: [
				{ role: "user", content: "q0", timestamp: 1 },
				{ ...first, content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 2 },
				{ role: "user", content: "q1", timestamp: 3 },
			],
		});
		if (haiku) {
			// Haiku's xhigh falls back to bound adaptive thinking: both field and beta.
			expect(fallback.body.thinking?.type).toBe("adaptive");
			expect(fallback.body.thinking?.block_binding).toEqual({ prefix_mismatch_behavior: "drop_block" });
			expect(fallback.beta).toContain(BINDING_BETA);
		} else {
			// The API's default adaptive thinking (field omitted) carries no binding, so no beta.
			expect(fallback.body.thinking).toBeUndefined();
			expect(fallback.beta).not.toContain(BINDING_BETA);
		}
	});

	it.each([
		[{ prefix_mismatch_behavior: "drop_block" }, true],
		[undefined, false],
	] as const)("an onPayload hook setting block_binding=%p gets the binding beta: %p", async (binding, expected) => {
		const { beta } = await request(model("claude-haiku-5-5"), hello(), {
			onPayload: payload => ({ ...(payload as object), thinking: { type: "adaptive", block_binding: binding } }),
		});
		expect(beta.includes(BINDING_BETA)).toBe(expected);
	});

	// Catalog Vertex rows keep binding controls off (Vertex rejects `block_binding`, #20765); an explicit
	// compat opt-in still binds, so the rawPredict body path that carries the beta stays reachable.
	const vertexFable = testModel("anthropic-messages", "google-vertex", "claude-fable-5-1", {
		baseUrl:
			"https://us-east5-aiplatform.googleapis.com/v1/projects/test/locations/us-east5/publishers/anthropic/models/claude-fable-5-1:streamRawPredict",
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		compat: { supportsThinkingBindingControls: true },
	});
	type Hook = AnthropicOptions["onPayload"];
	it.each<[string, Hook, boolean]>([
		[
			"a hook removes block_binding",
			payload => {
				const p = payload as Record<string, unknown>;
				const { block_binding: _dropped, ...thinking } = p.thinking as Record<string, unknown>;
				return { ...p, thinking };
			},
			false,
		],
		[
			"a hook switches thinking to disabled",
			payload => ({ ...(payload as object), thinking: { type: "disabled" } }),
			false,
		],
		["no hook runs on a bound request", undefined, true],
		[
			"a hook supplies the token without a binding",
			payload => ({ ...(payload as object), thinking: { type: "disabled" }, anthropic_beta: [BINDING_BETA] }),
			true,
		],
	])("Vertex rawPredict carries the binding token in anthropic_beta when %s", async (_label, onPayload, expected) => {
		const { body } = await request(vertexFable, hello(), {
			reasoning: Effort.High,
			...(onPayload ? { onPayload } : {}),
		});
		expect(body.anthropic_beta?.includes(BINDING_BETA) ?? false).toBe(expected);
	});
});
