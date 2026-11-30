import { expect, it } from "bun:test";
import type { BedrockOptions } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import {
	bedrockTestModel,
	BEDROCK_TEST_CONTEXT,
	type BedrockCapture,
	capturingBedrockFetch,
	withSkippedBedrockAuth,
} from "./helpers/bedrock-stream";
import { bedrockRequest } from "./helpers/uai4";

type Body = { requestMetadata?: Record<string, string> };
const malformed = { "bad*key": "x", longValue: "v".repeat(257) };
const kept = { good: "kept" };
const many = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, `v${i}`]));
function capture(options: Partial<BedrockOptions> = {}, tags?: Body["requestMetadata"]) {
	return bedrockRequest<Body>(bedrockTestModel({ requestMetadata: tags }), BEDROCK_TEST_CONTEXT, options);
}

it("merges model tags with per-call precedence", async () => {
	const body = await capture(
		{ requestMetadata: { environment: "staging", run: "42" } },
		{ team: "growth", environment: "prod" },
	);
	expect(body.requestMetadata).toEqual({ team: "growth", environment: "staging", run: "42" });
});

it.each([
	["drops malformed entries", { ...malformed, ...kept }, kept],
	["limits tags to sixteen", { ...many, extra: "x" }, many],
] as const)("%s", async (_case, requestMetadata, expected) => {
	expect((await capture({ requestMetadata })).requestMetadata).toEqual(expected);
});

it("validates metadata injected by onPayload", async () => {
	const body = await capture({
		onPayload: payload => ({ ...(payload as Body), requestMetadata: { ...malformed, ...kept } }),
	});
	expect(body.requestMetadata).toEqual(kept);
});

it("omits the entire field when no tags are present", async () => {
	expect(await capture()).not.toHaveProperty("requestMetadata");
});

it("forwards per-call metadata through streamSimple", async () => {
	const seen: BedrockCapture = {};
	await withSkippedBedrockAuth(async () => {
		await streamSimple(bedrockTestModel(), BEDROCK_TEST_CONTEXT, {
			fetch: capturingBedrockFetch(seen),
			requestMetadata: kept,
		}).result();
	});
	expect(seen.body).toHaveProperty("requestMetadata", kept);
});
