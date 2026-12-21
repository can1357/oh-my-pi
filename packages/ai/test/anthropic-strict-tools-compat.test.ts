import { expect, it } from "bun:test";
import { buildAnthropicClientOptions, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { inspectPayload, modelFixture, userContext } from "./helpers/uai9";

const context: Context = {
	...userContext("Hi"),
	tools: [
		{
			name: "edit",
			description: "edit a file",
			parameters: {
				type: "object",
				properties: { command: { type: "string" } },
				required: ["command"],
			},
		},
	],
};

async function toolStrict(model: Model<"anthropic-messages">) {
	const { payload } = await inspectPayload<{ tools: Array<{ name: string; strict?: boolean }> }>(observer =>
		streamAnthropic(model, context, { ...observer, apiKey: "sk-ant-api-test", isOAuth: false }),
	);
	const tool = payload.tools.find(tool => tool.name === "edit");
	if (!tool) throw new Error("No edit tool sent");
	return tool.strict;
}

it.each([true, false])("respects a Vertex-style proxy's disableStrictTools=%s", async disableStrictTools => {
	const model = modelFixture({
		id: "claude-sonnet-4-5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl:
			"https://us-east5-aiplatform.googleapis.com/v1/projects/example/locations/us-east5/publishers/anthropic/models/claude-sonnet-4-5:streamRawPredict",
		compat: disableStrictTools ? { disableStrictTools } : undefined,
	});
	expect(await toolStrict(model)).toBe(disableStrictTools ? undefined : true);
});

it.each([
	["https://example.inference.ai.azure.com/anthropic/v1", true],
	["https://example.services.ai.azure.com/anthropic/v1", true],
	["https://api.anthropic.com", false],
] as const)("gates Anthropic strict tools and structured-output beta on %s", async (baseUrl, disabled) => {
	const model = modelFixture({ id: "claude-sonnet-5", api: "anthropic-messages", provider: "anthropic", baseUrl });
	const options = buildAnthropicClientOptions({
		model,
		apiKey: "oauth-token",
		isOAuth: true,
		hasTools: false,
		thinkingEnabled: false,
	});
	expect((options.defaultHeaders["anthropic-beta"] ?? "").split(",")).toEqual(
		disabled
			? expect.not.arrayContaining(["structured-outputs-2025-12-15"])
			: expect.arrayContaining(["structured-outputs-2025-12-15"]),
	);
	expect(await toolStrict(model)).toBe(disabled ? undefined : true);
});
