import { expect, it } from "bun:test";
import { type BedrockOptions } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import type { ModelSpec } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { bedrockTestModel } from "./helpers/bedrock-stream";
import { bedrockRequest } from "./helpers/uai4";
import { userMessage } from "./helpers/uai7";

interface Body {
	messages: unknown[];
	additionalModelRequestFields?: {
		thinking?: { block_binding?: unknown; type?: string; display?: string };
		anthropic_beta?: string[];
		output_config?: { effort: string };
	};
	additionalModelResponseFieldPaths?: string[];
	toolConfig?: { toolChoice?: unknown };
}
const context = { messages: [userMessage("hi")] };
const tools = [{ name: "test_tool", description: "test", parameters: { type: "object" } }];
const fable = "us.anthropic.claude-fable-5-1-v1:0";
const target = (overrides?: Partial<ModelSpec<"bedrock-converse-stream">>) =>
	bedrockTestModel({ id: fable, reasoning: true, ...overrides });
const capture = (model = bedrockTestModel(), options?: BedrockOptions) => bedrockRequest<Body>(model, context, options);

it.each(["replacement", undefined] as const)("awaits an async onPayload hook returning %s", async replacement => {
	const body = await capture(undefined, {
		cacheRetention: "none",
		onPayload: async payload => {
			await Promise.resolve();
			if (replacement)
				return { ...(payload as Body), messages: [{ role: "user", content: [{ text: replacement }] }] };
		},
	});
	expect(body.messages).toEqual([{ role: "user", content: [{ text: replacement ?? "hi" }] }]);
});

it.each([
	[fable, "amazon-bedrock", undefined, "drop_block"],
	["global.anthropic.claude-opus-5-5", "bedrock-gateway", "error", "error"],
] as const)("sets thinking-binding controls on %s via %s", async (id, provider, behavior, expected) => {
	const body = await capture(target({ id, provider }), {
		reasoning: Effort.High,
		anthropicPrefixMismatchBehavior: behavior,
	});
	expect(body.additionalModelRequestFields?.thinking?.block_binding).toEqual({ prefix_mismatch_behavior: expected });
	expect(body.additionalModelRequestFields?.anthropic_beta).toContain("thinking-binding-controls-2026-08-01");
	expect(body.additionalModelResponseFieldPaths).toEqual(["/input_transformations"]);
});

const optedOut = () => target({ compat: { supportsThinkingBindingControls: false } });
it("omits thinking-binding controls but keeps adaptive thinking on opt-out", async () => {
	const body = await capture(optedOut(), { reasoning: Effort.High, anthropicPrefixMismatchBehavior: "error" });
	expect(body.additionalModelRequestFields).toEqual({
		thinking: { type: "adaptive", display: "summarized" },
		output_config: { effort: "high" },
	});
	expect(body.additionalModelResponseFieldPaths).toBeUndefined();
});

it.each([
	["prefix-bound even when opted out", optedOut, { auto: {} }],
	["not prefix-bound", bedrockTestModel, { any: {} }],
] as const)("maps forced tool choice for %s models", async (_case, model, expected) => {
	const body = await bedrockRequest<Body>(model(), { ...context, tools }, { toolChoice: "any" });
	expect(body.toolConfig?.toolChoice).toEqual(expected);
});
