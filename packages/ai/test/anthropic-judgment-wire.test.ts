import { expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { inspectPayload, modelFixture, userContext } from "./helpers/uai9";

const context: Context = {
	...userContext("Hi"),
	tools: [
		{
			name: "submit_judgment_answers",
			description: "submit judgment answers, one property per question id",
			parameters: {
				type: "object",
				properties: { q1: { type: "string" } },
				required: ["q1"],
			},
		},
		{
			name: "submit_judgment",
			description: "submit a judgment answer",
			parameters: {
				type: "object",
				properties: { answer: { type: "string" } },
				required: ["answer"],
			},
		},
	],
};

it("only the per-question answer tool is strict on the Anthropic wire", async () => {
	const model = modelFixture({
		id: "claude-sonnet-4-5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
	});
	const { payload } = await inspectPayload<{ tools: Array<{ name: string; strict?: boolean }> }>(observer =>
		streamAnthropic(model, context, { ...observer, apiKey: "sk-ant-api-test", isOAuth: false }),
	);
	const answers = payload.tools.find(tool => tool.name === "submit_judgment_answers");
	const judgment = payload.tools.find(tool => tool.name === "submit_judgment");
	expect(answers?.strict).toBe(true);
	expect(judgment).toBeDefined();
	expect("strict" in (judgment ?? {})).toBe(false);
});

it("keeps a `__proto__` question id as an own required property on the strict answer tool", async () => {
	const model = modelFixture({
		id: "claude-sonnet-4-5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
	});
	const protoContext: Context = {
		...userContext("Hi"),
		tools: [
			{
				name: "submit_judgment_answers",
				description: "submit judgment answers, one property per question id",
				parameters: JSON.parse(
					'{"type":"object","properties":{"__proto__":{"type":"string"},"q1":{"type":"string"}},"required":["__proto__","q1"]}',
				) as Record<string, unknown>,
			},
		],
	};
	const { payload } = await inspectPayload<{
		tools: Array<{ name: string; strict?: boolean; input_schema: { properties: object; required: string[] } }>;
	}>(observer => streamAnthropic(model, protoContext, { ...observer, apiKey: "sk-ant-api-test", isOAuth: false }));
	const answers = payload.tools.find(tool => tool.name === "submit_judgment_answers");
	expect(answers?.strict).toBe(true);
	expect(Object.hasOwn(answers?.input_schema.properties ?? {}, "__proto__")).toBe(true);
	expect(answers?.input_schema.required).toEqual(["__proto__", "q1"]);
});
