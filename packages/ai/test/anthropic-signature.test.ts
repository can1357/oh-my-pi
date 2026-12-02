/**
 * The Anthropic thinking signature is an opaque blob to us except for one
 * cleartext header field naming the model that produced the block. These pin
 * the parsing boundary against real wire bytes: a substitution detector that
 * misreads the header would either miss a swapped model or accuse an honest
 * one.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { spawnSync } from "node:child_process";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import {
	servedModelFromAnthropicSignature,
	servedModelFromOpenRouterReasoning,
} from "@oh-my-pi/pi-ai/providers/anthropic-signature";
import type { AnthropicEvent } from "./helpers/tai10-anthropic";
import { messageEnd, messageStart, textBlock, thinkingBlock, toolUseBlock } from "./helpers/tai10-anthropic";
import { stubAnthropicCreate, testModel } from "./helpers/uai2";

// Captured from OpenRouter → "Claude Platform on AWS" for anthropic/claude-opus-5 (2026-09-15).
const OPUS_5_SIGNATURE =
	"CAISnAIKrgEIERgCKkBun5aw4pp8OwMcmPih8WPkWUcibrzQ8Jg5AooTtYTxb4OGtHksxfgAiCJWYNO0xqC4zVwgAFZ0nU0+5/QoKQStMg1jbGF1ZGUtb3B1cy01OAFCCHRoaW5raW5nWiQ0YzBmMDQ2Zi0yNWZkLTQ1ZmItYmZiMy1hMDhhOGUyNDljYTd6HnVwcm9mXzAxMUNlUVRqY1ZkV2lES1F4d0Zlc3BldqgBndWi1QYSDDfLtFY9SutE7G2OLhoMvcDeJZgBIoqoYb4IIjBvpyKZu6JlaYZEy4cKXscU+OxzGZkpQapVraxYNEwKypi+Dbvz9FD2bO0yHjFhi5kqGwmcLJKipAse80nNfJfANbVYCqh6yW6HgnkXAxgB";
// Captured from api.anthropic.com for claude-fable-5-1: the v4 outer format
// whose header carries no model id.
const FABLE_5_1_V4_SIGNATURE = "CAQStgYKEAgRGAI4AUIIdGhpbmtpbmcSDCgdRY6PL4pRWmAaPxoMkEErP6SIhmUZXydSIjDBUTSM41Hv";
// OpenAI Responses `encrypted_content` (Fernet), never an Anthropic header.
const OPENAI_FERNET = "gAAAAABqqKjDeKWwGqlnw3QcNkzoMW4FNSSRdQoIAE2cBvpWtJW1CeF8SOHqZawrG5ebwSua9tWKUhWydIlL";

const withPrefix = (prefix: readonly number[]) =>
	Buffer.concat([Buffer.from(prefix), Buffer.from(OPUS_5_SIGNATURE, "base64")]).toString("base64");

describe("servedModelFromAnthropicSignature", () => {
	it("recovers the serving model id from a current-format signature", () => {
		expect(servedModelFromAnthropicSignature(OPUS_5_SIGNATURE)).toBe("claude-opus-5");
	});

	it.each([
		["a v4 signature whose header omits the model", FABLE_5_1_V4_SIGNATURE],
		["a foreign blob", OPENAI_FERNET],
		["non-base64", "not base64 at all!!"],
		["an empty string", ""],
	])("yields nothing for %s", (_, signature) => {
		expect(servedModelFromAnthropicSignature(signature)).toBeUndefined();
	});

	it("rejects a length above signed 32-bit range without looping", () => {
		const signature = Buffer.from([0x1a, 0x80, 0x80, 0x80, 0x80, 0x08]).toString("base64");
		const module = import.meta.resolve("@oh-my-pi/pi-ai/providers/anthropic-signature");
		// A synchronous parser loop cannot be interrupted by the test runner's timeout.
		// The bound only has to catch a hang: a cold `bun` that imports the provider
		// module took over 2 s on a loaded CI runner (spawnSync ETIMEDOUT).
		const result = spawnSync(
			process.execPath,
			[
				"-e",
				`import { servedModelFromAnthropicSignature } from ${JSON.stringify(module)};
console.log(servedModelFromAnthropicSignature(${JSON.stringify(signature)}));`,
			],
			{ encoding: "utf8", timeout: 20_000 },
		);
		expect(result.error).toBeUndefined();
		expect(result.stdout).toBe("undefined\n");
	}, 25_000);

	it.each([
		{ name: "overflowing tag", prefix: [0x88, 0x80, 0x80, 0x80, 0x10, 0x00] },
		{ name: "overlong tag", prefix: [0x88, 0x80, 0x80, 0x80, 0x80, 0x00, 0x00] },
		{ name: "overflowing length", prefix: [0x1a, 0x80, 0x80, 0x80, 0x80, 0x10] },
		{ name: "overlong length", prefix: [0x1a, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00] },
	])("rejects an $name before a valid header", ({ prefix }) => {
		expect(servedModelFromAnthropicSignature(withPrefix(prefix))).toBeUndefined();
	});

	it("skips an unknown field with the maximum protobuf field number", () => {
		expect(servedModelFromAnthropicSignature(withPrefix([0xf8, 0xff, 0xff, 0xff, 0x0f, 0x01]))).toBe("claude-opus-5");
	});

	it("reads only OpenRouter items that forward an Anthropic signature", () => {
		const item = (format: string) => ({ type: "reasoning.text", format, signature: OPUS_5_SIGNATURE });
		expect(servedModelFromOpenRouterReasoning(item("anthropic-claude-v1"))).toBe("claude-opus-5");
		expect(servedModelFromOpenRouterReasoning(item("google-gemini-v1"))).toBeUndefined();
		expect(servedModelFromOpenRouterReasoning({ type: "reasoning.encrypted", data: OPENAI_FERNET })).toBeUndefined();
	});
});

const sonnetModel = testModel("anthropic-messages", "anthropic", "claude-sonnet-5", {
	baseUrl: "https://api.anthropic.com",
});

function streamEvents(events: AnthropicEvent[]) {
	stubAnthropicCreate(() => [messageStart(), ...events]);
	return streamAnthropic(
		sonnetModel,
		{ messages: [{ role: "user", content: "17*23?", timestamp: 0 }] },
		{ apiKey: "sk-ant-test" },
	).result();
}

function varint(value: number): number[] {
	const bytes: number[] = [];
	while (value > 0x7f) {
		bytes.push((value & 0x7f) | 0x80);
		value >>>= 7;
	}
	bytes.push(value);
	return bytes;
}

/**
 * A v4 signature (`CAQS…`) with header kind `kind`, shaped like the ones
 * api.anthropic.com returned for claude-opus-5-5: `{1: 18, 3: 2, 7: 1, 8: kind}`,
 * followed by `ciphertextBytes` of opaque payload.
 */
function v4Signature(kind: string, ciphertextBytes = 4): string {
	const kindBytes = Buffer.from(kind);
	const header = [0x08, 0x12, 0x18, 0x02, 0x38, 0x01, 0x42, kindBytes.length, ...kindBytes];
	const envelope = [
		0x0a,
		header.length,
		...header,
		0x12,
		...varint(ciphertextBytes),
		...Array.from({ length: ciphertextBytes }, () => 0xab),
	];
	return Buffer.from([0x08, 0x04, 0x12, ...varint(envelope.length), ...envelope]).toString("base64");
}

describe("anthropic stream signatures", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("stamps upstreamModel from the signed thinking block while model stays the requested id", async () => {
		const message = await streamEvents([
			...thinkingBlock(0, "391", OPUS_5_SIGNATURE),
			...textBlock(1, "391"),
			...messageEnd(),
		]);

		expect(message.model).toBe("claude-sonnet-5");
		expect(message.upstreamModel).toBe("claude-opus-5");
	});

	it("marks only the thinking block whose signature names it narration", async () => {
		// A long reply's signature: past 13k characters on the wire.
		const narrationSignature = v4Signature("narration", 10_000);
		const message = await streamEvents([
			...thinkingBlock(0, "Check the log.", v4Signature("thinking")),
			...thinkingBlock(1, "The build is running.", narrationSignature),
			...toolUseBlock(2, "toolu_1", "wait", "{}"),
			...messageEnd("tool_use"),
		]);

		const [reasoning, narration] = message.content;
		expect(reasoning).toMatchObject({ type: "thinking", thinking: "Check the log." });
		expect(reasoning).not.toHaveProperty("narration");
		// Stays a signed thinking block so replay sends it back unchanged.
		expect(narration).toMatchObject({
			type: "thinking",
			thinking: "The build is running.",
			thinkingSignature: narrationSignature,
			narration: true,
		});
	});
});
