import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import {
	buildXaiOAuthStaticSeed,
	xaiOAuthModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { mergePreviousSnapshotModels } from "../scripts/generate-models";

const transcriber = "grok-voice-transcribe-2.0";
const voices = [
	transcriber,
	"grok-voice-transcribe-3.0",
	"grok-stt-1",
	"grok-voice-latest",
	"grok-voice-think-fast",
	"grok-voice-fast-1",
];

describe("xAI OAuth discovery", () => {
	test("enriches the sparse 4.7 model without turning voice IDs into chat rows (#12697)", async () => {
		const requests: [string, string | undefined, string | null][] = [];
		const fetch: FetchImpl = async (input, init) => {
			requests.push([String(input), init?.method, new Headers(init?.headers).get("authorization")]);
			return Response.json({ data: ["grok-4.7", ...voices].map(id => ({ id })) });
		};
		const options = xaiOAuthModelManagerOptions({ apiKey: "xai-oauth-test", fetch });
		const specs = await options.fetchDynamicModels?.();
		expect(requests).toEqual([["https://api.x.ai/v1/models", "GET", "Bearer xai-oauth-test"]]);
		expect(specs?.filter(model => /^(grok-voice|grok-stt)/.test(model.id))).toEqual([]);
		const model = specs?.find(model => model.id === "grok-4.7");
		if (!model) throw new Error("Expected the enriched grok-4.7 model");
		expect(model).toMatchObject({
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 500_000,
			maxTokens: 500_000,
		});
		expect(getSupportedEfforts(buildModel(model))).toEqual([
			Effort.Minimal,
			Effort.Low,
			Effort.Medium,
			Effort.High,
			Effort.XHigh,
		]);
		expect(options.staticModels?.find(model => model.id === transcriber)).toMatchObject({
			api: "xai-stt",
			baseUrl: "https://api.x.ai/v1",
		});
	});

	test("a previous snapshot cannot resurrect excluded grok-voice ids alongside the seeded transcriber", () => {
		const seed = buildXaiOAuthStaticSeed().find(model => model.id === transcriber);
		if (!seed) throw new Error("Expected the grok-voice-transcribe-2.0 seed row");
		const chat = buildModel({ ...seed, id: "grok-4.7" });
		const realtime = buildModel({ ...seed, id: "grok-voice-latest" });
		const merged = mergePreviousSnapshotModels(
			[seed],
			{ "xai-oauth": { [chat.id]: chat, [realtime.id]: realtime, [seed.id]: buildModel(seed) } },
			new Set(),
		);
		expect(merged.map(model => model.id)).toEqual([transcriber, "grok-4.7"]);
	});
});
