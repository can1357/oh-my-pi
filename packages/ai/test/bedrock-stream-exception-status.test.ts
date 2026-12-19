import { expect, it } from "bun:test";
import { isContextOverflow, retriable } from "@oh-my-pi/pi-ai/error";
import { bedrockStreamExceptionStatus, streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	bedrockStreamExceptionFrame,
	bedrockTestModel,
	BEDROCK_TEST_CONTEXT,
	encodeBedrockFrame,
} from "./helpers/bedrock-stream";

it.each([
	["accessDeniedException", 403],
	["conflictException", 400],
	["internalServerException", 500],
	["modelErrorException", 424],
	["modelNotReadyException", 429],
	["modelStreamErrorException", 424],
	["modelTimeoutException", 408],
	["resourceNotFoundException", 404],
	["serviceQuotaExceededException", 400],
	["serviceUnavailableException", 503],
	["throttlingException", 429],
	["validationException", 400],
	["InternalServerException", 500],
	["ThrottlingException", 429],
	["someFutureException", 400],
] as const)("maps Bedrock stream shape %s to HTTP %d", (shape, status) => {
	expect(bedrockStreamExceptionStatus(shape)).toBe(status);
});

// Exceptions inside HTTP 200 must carry the status of the frame, not the HTTP response.
it.each([
	["internalServerException", 500, true],
	["throttlingException", 429, true],
	["ServiceUnavailableException", 503, true],
	["validationException", 400, false],
	["someFutureException", 400, false],
] as const)(
	"surfaces %s frames as HTTP %d, retryable: %s",
	async (shape, status, retry) => {
		const frame =
			shape === "ServiceUnavailableException"
				? encodeBedrockFrame(
						{ ":message-type": "error", ":error-code": shape, ":error-message": "Service unavailable" },
						new Uint8Array(),
					)
				: bedrockStreamExceptionFrame(shape, "Request failed in Bedrock");
		const stream = streamBedrock(bedrockTestModel(), BEDROCK_TEST_CONTEXT, {
			bearerToken: "test-token",
			fetch: async () => new Response(frame, { headers: { "content-type": "application/vnd.amazon.eventstream" } }),
		});
		for await (const event of stream) {
			if (event.type !== "error") continue;
			expect(event.error.stopReason).toBe("error");
			expect(event.error.errorStatus).toBe(status);
			expect(event.error.errorId !== undefined && retriable(event.error.errorId)).toBe(retry);
			return;
		}
		throw new Error("Expected a stream error event");
	},
	10_000,
);

it.each([
	["fitted Astra request", "us.openai.gpt-6.3-astra", 937_700, 108_204, true],
	["short Astra request", "us.openai.gpt-6.3-astra", 10_000, 128_000, false],
	["Astra request with a small explicit output cap", "us.openai.gpt-6.3-astra", 937_700, 1_024, false],
	["other Bedrock model near its window", "us.openai.gpt-6.2-astra", 937_700, 108_204, false],
] as const)(
	"only sends near-window Astra validation failures to compaction: %s",
	async (_name, id, prompt, maxTokens, overflow) => {
		const model = getBundledModel<"bedrock-converse-stream">("amazon-bedrock", id);
		const frame = bedrockStreamExceptionFrame(
			"validationException",
			"The model returned the following errors: The provided request is not valid",
		);
		const result = await streamBedrock(model, BEDROCK_TEST_CONTEXT, {
			bearerToken: "test-token",
			estimatedPromptTokens: prompt,
			maxTokens,
			fetch: async () => new Response(frame, { headers: { "content-type": "application/vnd.amazon.eventstream" } }),
		}).result();
		expect(result.errorStatus).toBe(400);
		expect(isContextOverflow(result, model.contextWindow ?? undefined)).toBe(overflow);
	},
);
