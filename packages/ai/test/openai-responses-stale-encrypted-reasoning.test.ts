import { describe, expect, test } from "bun:test";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { type ResponsesWireEvent, sse, textEvents } from "./fixtures/openai-responses-server";
import { assistantMessage, scriptedFetch, toolResult, type WireItem } from "./helpers/tai4";

// Meta answers this 400 for a replayed blob it no longer honors (key rotation,
// another credential, idle resume); OpenCode's gateway wraps the same refusal.
const META_REFUSAL = "reasoning `encrypted_content` was not issued to this caller";
const GATEWAY_REFUSAL = `Upstream request failed: [invalid_request_error] ${META_REFUSAL}`;
// A gateway in front of Bedrock refuses a blob from another account without naming `encrypted_content`.
const BEDROCK_REFUSAL = "Bedrock us-east-1: encrypted reasoning was created for a different account or provider";
// Bedrock Mantle's gateway refuses a blob issued under the same live, unchanged
// model with "account or model" instead of "account or provider".
const MANTLE_REFUSAL = "encrypted reasoning was created for a different account or model";

const model: Model<"openai-responses"> = buildModel(
	seedModels<"openai-responses">("meta").find(spec => spec.id === "muse-spark-1.3")!,
);

/** A tool-call turn and an answer turn, both carrying encrypted reasoning the server no longer honors. */
function staleHistory(): Context {
	const turn = (n: number, content: AssistantMessage["content"], item: WireItem, extra = {}) =>
		assistantMessage(model, content, {
			...extra,
			providerPayload: createOpenAIResponsesHistoryPayload(model.provider, [
				{ type: "reasoning", id: `rs_dead_${n}`, summary: [], encrypted_content: `dead-blob-${n}` },
				item,
			]),
		});
	const output = [{ type: "output_text", text: "Found README.md.", annotations: [] }];
	return {
		messages: [
			{ role: "user", content: "list files", timestamp: 1 },
			turn(1, [{ type: "toolCall", id: "call_ls|fc_ls", name: "bash", arguments: { command: "ls" } }], {
				type: "function_call",
				id: "fc_ls",
				call_id: "call_ls",
				name: "bash",
				arguments: '{"command":"ls"}',
			}),
			toolResult("call_ls|fc_ls", "bash", "README.md", { timestamp: 3 }),
			turn(
				2,
				[{ type: "text", text: "Found README.md." }],
				{ type: "message", id: "msg_found", role: "assistant", status: "completed", content: output },
				{ stopReason: "stop", timestamp: 4 },
			),
			{ role: "user", content: "summarize it", timestamp: 5 },
		],
	};
}

const refusal = (message: string, param?: string) =>
	Response.json({ error: { message, type: "invalid_request_error", param } }, { status: 400 });

/** A successful text turn preceded by a reasoning item carrying a blob issued by the current key. */
function answer(text: string, blob: string, id: string): ResponsesWireEvent[] {
	const reasoning = { type: "reasoning", id: `rs_${id}`, summary: [], encrypted_content: blob };
	const [created, ...rest] = textEvents(text, id);
	return [
		created,
		{ type: "response.output_item.added", item: { ...reasoning, encrypted_content: undefined } },
		{ type: "response.output_item.done", item: reasoning },
		...rest,
	];
}

/** Streams a turn over `history` against `responses` served in order; returns the result and request inputs. */
async function run(history: Context, ...responses: Array<() => Response>) {
	const { fetch, bodies } = scriptedFetch(...responses);
	const result = await streamOpenAIResponses(model, history, { apiKey: "key", fetch }).result();
	return { result, inputs: bodies.map(body => body.input as WireItem[]) };
}

const blobs = (input: WireItem[]) =>
	input.filter(item => item.type === "reasoning").map(item => item.encrypted_content);

function assistantTexts(input: WireItem[]): string[] {
	return input
		.filter(item => item.type === "message" && item.role === "assistant" && Array.isArray(item.content))
		.flatMap(item => (item.content as Array<{ text?: string }>).map(part => part.text ?? ""));
}

const recovered = () => sse(answer("Summary.", "fresh-blob", "resp_recovered"));
const bedrockRefusal = () => refusal(BEDROCK_REFUSAL, "validation_error");
const mantleRefusal = () => refusal(MANTLE_REFUSAL, "validation_error");

describe("Responses replay of refused encrypted reasoning", () => {
	test("retries once without the refused blobs and keeps visible text and tool history", async () => {
		const { result, inputs } = await run(staleHistory(), () => refusal(GATEWAY_REFUSAL), recovered);

		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "Summary." }));
		expect(inputs).toHaveLength(2);
		expect(blobs(inputs[0])).toEqual(["dead-blob-1", "dead-blob-2"]);
		const retried = inputs[1];
		expect(blobs(retried)).toEqual([]);
		for (const type of ["function_call", "function_call_output"])
			expect(retried.filter(item => item.type === type).map(item => item.call_id)).toEqual(["call_ls"]);
		expect(assistantTexts(retried)).toEqual(["Found README.md."]);
		expect(retried.filter(item => item.role === "user")).toHaveLength(2);
	});

	test("surfaces a second refusal after exactly one retry", async () => {
		const { result, inputs } = await run(
			staleHistory(),
			() => refusal(META_REFUSAL),
			() => refusal(META_REFUSAL),
		);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("was not issued to this caller");
		expect(inputs).toHaveLength(2);
	});

	test("drops the refused blobs on the retry after a Bedrock gateway's refusal", async () => {
		const { result, inputs } = await run(staleHistory(), bedrockRefusal, recovered);
		expect(result.stopReason).toBe("stop");
		expect(inputs).toHaveLength(2);
		expect(blobs(inputs[0])).toEqual(["dead-blob-1", "dead-blob-2"]);
		expect(blobs(inputs[1])).toEqual([]);
	});

	test("treats a same-model account-bound refusal as refused encrypted reasoning", async () => {
		const { result, inputs } = await run(staleHistory(), mantleRefusal, mantleRefusal);
		expect(inputs).toHaveLength(2);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("different account or model");
	});

	test("drops the refused blobs on the retry after a same-model account-bound refusal", async () => {
		const { result, inputs } = await run(staleHistory(), mantleRefusal, recovered);
		expect(result.stopReason).toBe("stop");
		expect(inputs).toHaveLength(2);
		expect(blobs(inputs[0])).toEqual(["dead-blob-1", "dead-blob-2"]);
		expect(blobs(inputs[1])).toEqual([]);
	});

	test("drops a blob stored only in a thinkingSignature on the same-model retry", async () => {
		// A rehydrated session may carry the reasoning item only inside a
		// thinking block's signature. The provider payload is absent here.
		const signature = JSON.stringify({
			type: "reasoning",
			id: "rs_dead_sig",
			summary: [],
			encrypted_content: "dead-blob-sig",
		});
		const history: Context = {
			messages: [
				{ role: "user", content: "list files", timestamp: 1 },
				assistantMessage(model, [
					{ type: "thinking", thinking: "considering", thinkingSignature: signature },
					{ type: "text", text: "Found README.md." },
				], { stopReason: "stop", timestamp: 2 }),
				{ role: "user", content: "summarize it", timestamp: 5 },
			],
		};
		const { result, inputs } = await run(history, mantleRefusal, recovered);
		expect(result.stopReason).toBe("stop");
		expect(inputs).toHaveLength(2);
		expect(blobs(inputs[0])).toEqual(["dead-blob-sig"]);
		expect(blobs(inputs[1])).toEqual([]);
	});

	test("recovers an in-stream refusal only while no output has streamed", async () => {
		const inStreamRefusal = { type: "error", code: "invalid_request_error", message: META_REFUSAL, param: null };

		const before = await run(staleHistory(), () => sse([inStreamRefusal]), recovered);
		expect(before.result.stopReason).toBe("stop");
		expect(before.inputs).toHaveLength(2);
		expect(blobs(before.inputs[1])).toEqual([]);

		const partial = answer("Partial", "fresh-blob", "resp_partial").slice(0, 6);
		const after = await run(staleHistory(), () => sse([...partial, inStreamRefusal]));
		expect(after.result.stopReason).toBe("error");
		expect(after.result.errorMessage).toContain("was not issued to this caller");
		expect(after.inputs).toHaveLength(1);
	});

	test("later turns of a recovered session no longer replay the refused blobs", async () => {
		const history = staleHistory();
		const first = await run(history, () => refusal(META_REFUSAL), recovered);
		expect(first.result.stopReason).toBe("stop");

		// A fresh call with no provider session state, as after a restart or resume.
		history.messages.push(first.result, { role: "user", content: "and now?", timestamp: 7 });
		const later = await run(history, () => sse(answer("Done.", "next-blob", "resp_later")));

		expect(later.result.stopReason).toBe("stop");
		expect(later.inputs).toHaveLength(1);
		expect(blobs(later.inputs[0])).toEqual(["fresh-blob"]);
		expect(assistantTexts(later.inputs[0])).toEqual(["Found README.md.", "Summary."]);
	});
});
