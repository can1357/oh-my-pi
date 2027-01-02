/**
 * Bedrock rows arrive from upstream with `maxTokens` copied from the context window, so a request that
 * does not set its own output budget asks Bedrock for more than the model accepts:
 * - Qwen (262000 against a 262144 window) gets a 400 back — "This model's maximum context length is
 *   262144 tokens. However, you requested 262000 output tokens" (#12089). AWS publishes the real caps on
 *   the model cards (model-card-qwen-qwen3-next-80b-a3b, -qwen3-vl-235b-a22b, -qwen3-coder-next).
 * - Kimi K3.1's 1,048,576 cap makes the output-budget fit lower the cap from a local prompt estimate; a
 *   low estimate overflows the window and Bedrock rejects with "The task request was rejected by the
 *   target". Moonshot documents a 131072 K3-series default (https://platform.kimi.ai/docs/api/chat).
 *
 * These run the correction path (`buildModel` → `resolveModelPolicy` → `limits-patch`) against
 * upstream-shaped specs, so they fail if a rule is dropped even while `models.json` holds a corrected value.
 */
import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { modelSpec } from "./helpers/tcatalog2";

test.each([
	// model id, context window, upstream max tokens, documented max output tokens
	["qwen.qwen3-next-80b-a3b", 262_144, 262_000, 8_000],
	["qwen.qwen3-vl-235b-a22b", 262_144, 262_000, 8_000],
	["qwen.qwen3-coder-next", 262_144, 262_000, 16_000],
	["global.moonshotai.kimi-k3.1", 1_048_576, 1_048_576, 131_072],
	["global.moonshotai.kimi-k3.2-flash", 1_048_576, 1_048_576, 131_072],
	// Guards the patch from applying provider-wide: ids the KDL does not name pass through untouched.
	["qwen.qwen3-coder-next-unlisted", 262_144, 262_000, 262_000],
])(
	"Bedrock %s resolves to its documented output cap and keeps its window",
	(id, contextWindow, maxTokens, expected) => {
		const model = buildModel(
			modelSpec(id, "bedrock-converse-stream", "amazon-bedrock", {
				baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
				contextWindow,
				maxTokens,
			}),
		);
		expect(model.maxTokens).toBe(expected);
		expect(model.contextWindow).toBe(contextWindow);
	},
);
