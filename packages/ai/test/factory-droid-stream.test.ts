import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { streamSimple } from "../src/stream";
import type { Model, SimpleStreamOptions } from "../src/types";
import {
	anthropicChunks,
	type CapturedRequest,
	captureFetch,
	completionsChunks,
	factoryModel,
	responsesChunks,
	WORKOS_TOKEN,
} from "./helpers/factory-droid";
import { prompt } from "./helpers/tai6";

const responses = responsesChunks("ok");

describe("Factory Droid public stream controls", () => {
	it.each<{
		name: string;
		model: Model<"factory-droid-agent">;
		chunks: string[];
		options: SimpleStreamOptions;
		body: Record<string, unknown>;
		upstream?: string;
	}>([
		{
			name: "does not purchase reasoning when an optional-reasoning turn is forced off",
			model: factoryModel("kimi-k3"),
			chunks: completionsChunks("ok", "kimi-k3"),
			options: { reasoning: Effort.High, forceReasoningOff: true },
			body: { reasoning_effort: "none" },
		},
		{
			// A trailing "# Juice: N" item would ask the model to reason anyway.
			name: "disables Responses reasoning without a thinking-budget instruction",
			model: factoryModel("gpt-5.6-terra", ["snowflake"]),
			chunks: responses,
			options: { disableReasoning: true },
			body: { reasoning: { effort: "none" } },
		},
		{
			name: "keeps thinking enabled while omitting its summary when requested",
			model: factoryModel("claude-sonnet-5"),
			chunks: anthropicChunks("ok"),
			options: { reasoning: Effort.High, hideThinkingSummary: true },
			body: { thinking: { type: "adaptive", display: "omitted" } },
		},
		{
			name: "honors caller verbosity over the registry response default",
			model: factoryModel("gpt-5.6-terra"),
			chunks: responses,
			options: { reasoning: Effort.High, textVerbosity: "high" },
			body: { text: { verbosity: "high" } },
		},
		...[
			["gpt-6-sol-fast", "priority"],
			["gpt-6-luna-fast", "priority"],
			["gpt-6.1-sol-ultrafast", "ultrafast"],
			["gpt-6-astra-ultrafast", "ultrafast"],
		].map(([id, tier]) => ({
			name: `requests ${id} on OpenAI's ${tier} service tier`,
			model: factoryModel(id),
			chunks: responses,
			options: { reasoning: Effort.Low },
			body: { service_tier: tier },
			upstream: "openai",
		})),
		{
			name: "asks Factory to accept Beam tool-call turns that arrive without reasoning",
			model: factoryModel("beam-1.0"),
			chunks: completionsChunks("ok", "beam-1.0"),
			options: { reasoning: Effort.High },
			body: { reasoning_effort: "high", allow_missing_thinking: true },
			upstream: "baseten",
		},
	])("$name", async ({ model, chunks, options, body, upstream }) => {
		const captured: CapturedRequest[] = [];
		const result = await streamSimple(model, prompt("hello"), {
			apiKey: WORKOS_TOKEN,
			fetch: captureFetch(captured, chunks),
			...options,
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(captured[0].body).toMatchObject(body);
		expect(JSON.stringify(captured[0].body)).not.toContain("Juice");
		expect(captured[0].body.reasoning_history).toBeUndefined();
		if (upstream) expect(captured[0].headers["x-api-provider"]).toBe(upstream);
	});
});
