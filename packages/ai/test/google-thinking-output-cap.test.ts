import { describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, ThinkingBudgets } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { captureRequests, userMessage } from "./helpers/uai7";

// Gemini counts thinking against `maxOutputTokens`, while a caller's
// `maxTokens` is the answer budget. A small budget sent as the total cap is
// exhausted by thinking and the request ends with no answer (thought-only).

interface GenerationConfig {
	maxOutputTokens?: number;
	thinkingConfig?: { includeThoughts?: boolean; thinkingBudget?: number; thinkingLevel?: string };
}

const ctx: Context = { messages: [userMessage("ping")] };

function bundled(provider: GeneratedProvider, id: string): Model<Api> {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`missing bundled model ${provider}/${id}`);
	return model;
}

async function captureGenerationConfig(
	model: Model<Api>,
	maxTokens: number | undefined,
	options: { thinkingBudgets?: ThinkingBudgets; reasoning?: Effort } = {},
): Promise<GenerationConfig | undefined> {
	const { fetch, requests } = captureRequests(() =>
		Response.json({ error: { message: "bad request" } }, { status: 400 }),
	);
	await streamSimple(model, ctx, {
		apiKey: "k",
		maxTokens,
		reasoning: options.reasoning ?? Effort.High,
		thinkingBudgets: options.thinkingBudgets,
		fetch,
	}).result();
	return (JSON.parse(String(requests[0]?.body)) as { generationConfig?: GenerationConfig }).generationConfig;
}

describe("Google thinking headroom in maxOutputTokens", () => {
	it.each([
		["google-generative-ai level", bundled("google", "gemini-3.1-pro-preview")],
		["google-vertex level", bundled("google-vertex", "gemini-3.1-pro-preview")],
	])("%s adds the effort's thinking estimate on top of the caller budget", async (_name, model) => {
		const config = await captureGenerationConfig(model, 512);

		expect(config?.maxOutputTokens).toBe(512 + 16384);
		expect(config?.thinkingConfig?.thinkingLevel).toBe("HIGH");
	});

	it.each([
		["room for the full thinking budget", 65_536, 512 + 24576, { thinkingBudget: 24576 }],
		["room for truncated thinking", 8192, 8192, { thinkingBudget: 8192 - 1024 }],
		["no room for thinking", 1000, 512, { includeThoughts: false, thinkingBudget: 0 }],
	] as const)(
		"budgets the answer at the Gemini 2.5 model cap with %s",
		async (_name, maxTokens, cap, thinkingConfig) => {
			const config = await captureGenerationConfig({ ...bundled("google", "gemini-2.5-flash"), maxTokens }, 512);
			expect(config).toMatchObject({ maxOutputTokens: cap, thinkingConfig });
		},
	);

	it.each([
		["google-generative-ai", bundled("google", "gemini-2.5-flash")],
		[
			"google-vertex",
			{
				...bundled("google", "gemini-2.5-flash"),
				api: "google-vertex",
				provider: "google-vertex",
			} satisfies Model<Api>,
		],
	])("%s keeps headroom for an explicit dynamic budget (-1)", async (_name, model) => {
		const config = await captureGenerationConfig(model, 512, { thinkingBudgets: { high: -1 } });

		// The catalog high budget (24576) stands in for the dynamic budget when sizing the cap.
		expect(config?.maxOutputTokens).toBe(512 + 24576);
		expect(config?.thinkingConfig?.thinkingBudget).toBe(-1);
	});

	it("sends no cap when neither the caller nor the model has one", async () => {
		const config = await captureGenerationConfig(
			{ ...bundled("google", "gemini-3.1-pro-preview"), maxTokens: null },
			undefined,
		);

		expect(config).toBeDefined();
		expect(config?.maxOutputTokens).toBeUndefined();
	});
});

describe("Gemini 4 Hydrogen xhigh thinking level", () => {
	// Google's SDK enum stops at HIGH; clamping xhigh to it silently drops Hydrogen's deepest tier.
	it.each([
		["google-generative-ai", bundled("google", "gemini-4-hydrogen")],
		["google-vertex", bundled("google-vertex", "gemini-4-hydrogen")],
	])("%s sends the documented xhigh level", async (_name, model) => {
		const config = await captureGenerationConfig(model, 512, { reasoning: Effort.XHigh });

		expect(config?.thinkingConfig?.thinkingLevel).toBe("xhigh");
	});
});

describe("Gemini Helium thinking levels", () => {
	it.each([
		[Effort.Minimal, "MINIMAL"],
		[Effort.XHigh, "xhigh"],
	] as const)("sends %s as %s on google-generative-ai", async (reasoning, expected) => {
		const config = await captureGenerationConfig(bundled("google", "gemini-helium"), 512, { reasoning });

		expect(config?.thinkingConfig?.thinkingLevel).toBe(expected);
	});
});
