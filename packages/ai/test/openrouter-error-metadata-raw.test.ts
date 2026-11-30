import { expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { testModel, userMessage } from "./helpers/uai7";

const headline = "Access denied by security policy";
const raw = "Anthropic returned 403: content flagged by the account's data-retention policy";

function rejected(extra?: { raw: string; provider_name: string }): FetchImpl {
	return async () => Response.json({ error: { message: headline, code: 403, metadata: extra } }, { status: 403 });
}

function model<T extends Api>(api: T): Model<T> {
	return testModel({
		id: "anthropic/claude-sonnet-4.5",
		api,
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
	});
}

const context = { messages: [userMessage("ping")] };
const options = { apiKey: "test-key", fetch: rejected({ raw, provider_name: "Anthropic" }) };

it.each([
	[
		"chat completions",
		() => streamOpenAICompletions(model("openrouter") as unknown as Model<"openai-completions">, context, options),
	],
	["responses", () => streamOpenAIResponses(model("openai-responses"), context, options)],
] as const)("reports upstream detail and OpenRouter's own headline on %s (#10906)", async (_api, send) => {
	const message = await send().result();
	expect(message.errorStatus).toBe(403);
	expect(message.errorMessage).toContain(headline);
	expect(message.errorMessage).toContain(raw);
});

it("does not append a bare status line without upstream detail", async () => {
	const message = await streamOpenAICompletions(
		model("openrouter") as unknown as Model<"openai-completions">,
		context,
		{
			...options,
			fetch: rejected(),
		},
	).result();
	expect(message.errorMessage).toContain(headline);
	expect(
		message.errorMessage
			?.trim()
			.split("\n")
			.filter(line => line.trim()),
	).toHaveLength(1);
});
