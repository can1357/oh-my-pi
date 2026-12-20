import { describe, expect, it } from "bun:test";
import { completionsDropsOwnThinking, convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai/types";
import {
	assistantMessage,
	chunk,
	completionsModel,
	deltaStream,
	replayToolTurn,
	runStream,
	toolResult,
	userContext,
} from "./helpers/tai8";

const model = (id: string, provider: string, baseUrl: string) =>
	completionsModel({ id, provider, baseUrl, reasoning: true });
const bifrost = (id: string) => model(id, "bifrost", "http://localhost:8080/v1");
const openrouter = (id = "google/gemini-3-pro-preview") => model(id, "openrouter", "https://openrouter.ai/api/v1");
const format = "google-gemini-v1";
// Built at runtime so no credential-shaped literal sits in the source.
const token = `ghp_${"Ab1".repeat(12)}`;

const call = (index: number, id: string, name = "get_weather", args = '{"city":"Paris"}') => ({
	tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }],
});
const text = (value: string, extra?: object) => ({ type: "reasoning.text", text: value, format, index: 0, ...extra });
const mirrored = (value: string) => ({ reasoning: value, reasoning_details: [text(value)] });
const turn = (...deltas: Record<string, unknown>[]) => deltaStream(deltas, "tool_calls");
const replay = (target: Model<"openai-completions">, firstTurn: Response, redact = false) =>
	withCredentialRedaction(redact, () => replayToolTurn(target, firstTurn, { restore: true }));

/** Bifrost (Gemini upstream) wire shape: `: heartbeat` comments, null usage/logprobs, details-only reasoning. */
function bifrostStream(...frames: Array<Record<string, unknown> | number>): Response {
	const lines = frames.map(frame =>
		typeof frame === "number"
			? ": heartbeat\n".repeat(frame)
			: `data: ${JSON.stringify(chunk({ usage: null, choices: [{ index: 0, finish_reason: null, logprobs: null, ...frame }] }))}\n\n`,
	);
	return new Response(`${lines.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}
const bifrostText = (value: string) => ({
	delta: { role: "assistant", reasoning_details: [{ index: 0, type: "reasoning.text", text: value }] },
});

describe("openai-completions reasoning_details", () => {
	it("keeps Bifrost gemini-2.5 reasoning.text as thinking and replays the signature-shaped encrypted entry", async () => {
		const encrypted = { index: 0, type: "reasoning.encrypted", signature: "gemini-2.5-thought-signature" };
		const { assistant, thinkingDeltas, replayed } = await replay(
			bifrost("gemini/gemini-2.5-flash"),
			bifrostStream(
				bifrostText("**Analyzing**\n\nA."),
				2,
				bifrostText("**Comparing**\n\nB."),
				{ delta: { role: "assistant", content: "3^20 is larger", reasoning_details: [encrypted] } },
				{ delta: { role: "assistant", content: ".\n" } },
				{ delta: { role: "assistant", ...call(0, "get_weather") }, finish_reason: "tool_calls" },
			),
		);

		expect(thinkingDeltas.join("")).toBe("**Analyzing**\n\nA.**Comparing**\n\nB.");
		expect(assistant.content.map(block => block.type)).toEqual(["thinking", "text", "toolCall"]);
		expect(assistant.content[0]).toMatchObject({ thinking: "**Analyzing**\n\nA.**Comparing**\n\nB." });
		// Bifrost drops the model's own thinking on replay, so only the encrypted entry goes back.
		expect(replayed.reasoning_details).toEqual([encrypted]);
		expect(replayed.tool_calls).toMatchObject([{ id: "get_weather", function: { name: "get_weather" } }]);
	});

	it("replays Bifrost gemini-3.5 encrypted entries with their tool_call id unchanged", async () => {
		const encrypted = { id: "tool_call_call_1", index: 0, type: "reasoning.encrypted", signature: "sig-3.5" };
		const { assistant, thinkingDeltas, replayed } = await replay(
			bifrost("gemini/gemini-3.5-flash"),
			bifrostStream(
				bifrostText("**Comparing**"),
				2,
				bifrostText(" refining"),
				3,
				bifrostText(" confirmed."),
				1,
				{ delta: { role: "assistant", reasoning_details: [encrypted], ...call(0, "call_1_ts_sig-3.5") } },
				{ delta: { role: "assistant" }, finish_reason: "tool_calls" },
			),
		);

		expect(thinkingDeltas.join("")).toBe("**Comparing** refining confirmed.");
		expect(assistant.content[0]).toMatchObject({ type: "thinking", thinking: "**Comparing** refining confirmed." });
		expect(replayed.reasoning_details).toEqual([encrypted]);
		expect(replayed.tool_calls).toMatchObject([{ id: "call_1_ts_sig-3.5" }]);
	});

	it("round-trips OpenRouter's reasoning string plus reasoning_details without duplicating thinking", async () => {
		const encrypted = { type: "reasoning.encrypted", data: "encrypted-blob", id: "call_1", format, index: 1 };
		const { assistant, thinkingDeltas, replayed } = await replay(
			openrouter(),
			turn(
				{
					role: "assistant",
					reasoning: "Need weather. ",
					reasoning_details: [text("Need weather. ", { signature: null })],
				},
				mirrored("Call the tool."),
				{ reasoning_details: [text("", { signature: "text-signature" })] },
				{ ...call(0, "call_1"), reasoning_details: [encrypted] },
			),
		);

		expect(thinkingDeltas.join("")).toBe("Need weather. Call the tool.");
		expect(assistant.content.filter(block => block.type === "thinking")).toMatchObject([
			{ thinking: "Need weather. Call the tool." },
		]);
		expect(replayed.reasoning_details).toEqual([
			text("Need weather. Call the tool.", { signature: "text-signature" }),
			encrypted,
		]);
		expect(replayed.tool_calls).toMatchObject([{ id: "call_1", function: { name: "get_weather" } }]);
	});

	it("combines distinct channels live and replays the readable trace once, without the placeholder", async () => {
		const { assistant, thinkingDeltas, replayed } = await replay(
			openrouter("moonshotai/kimi-k3"),
			turn(
				{ reasoning_content: " … ", reasoning: "Read docs." },
				{ reasoning_details: [text("Check implementation.")] },
				{ content: "<think>Compare results.</think>Answer." },
				call(0, "call_1"),
			),
		);
		expect(thinkingDeltas.join("")).toBe("Read docs.Check implementation.Compare results.");
		expect(assistant.content.filter(block => block.type === "thinking").map(block => block.thinking)).toEqual([
			"Read docs.",
			"Check implementation.",
			"Compare results.",
		]);
		expect(replayed.reasoning).toBe("Read docs.\nCheck implementation.\nCompare results.");
		expect(replayed.content).toBe("Answer.");
	});

	it("renders reasoning.text once when the mirrored reasoning string streams after it", async () => {
		const { assistant, thinkingDeltas } = await replay(
			openrouter(),
			turn(
				{ role: "assistant", reasoning_details: [text("Same thought.")] },
				{ reasoning: "Same thought." },
				call(0, "call_1"),
			),
		);

		expect(thinkingDeltas.join("")).toBe("Same thought.");
		expect(assistant.content.map(block => block.type)).toEqual(["thinking", "toolCall"]);
	});

	it("keeps appending reasoning.text once it won the turn, even beside a reasoning string", async () => {
		const { assistant, thinkingDeltas, replayed } = await replay(
			openrouter(),
			turn(
				{ role: "assistant", reasoning_details: [text("Check the city. ")] },
				mirrored("Call the tool."),
				call(0, "call_1"),
			),
		);

		expect(thinkingDeltas.join("")).toBe("Check the city. Call the tool.");
		expect(assistant.content.filter(block => block.type === "thinking")).toMatchObject([
			{ thinking: "Check the city. Call the tool." },
		]);
		expect(replayed.reasoning_details).toEqual([text("Check the city. Call the tool.")]);
	});

	it.each<[string, Record<string, unknown>[]]>([
		[
			"whitespace",
			[
				{ reasoning: "Review", reasoning_details: [text("Re")] },
				{ reasoning_details: [text("view ")] },
				{ reasoning: " inputs before publishing.", reasoning_details: [text("inputs before publishing.")] },
			],
		],
		[
			"text",
			[
				{ reasoning: "Review", reasoning_details: [text("Review inputs")] },
				{ reasoning: " inputs before", reasoning_details: [text(" before")] },
				{ reasoning: " publishing.", reasoning_details: [text(" publishing.")] },
			],
		],
		[
			"text after an identical frame",
			[
				mirrored("Review"),
				{ reasoning: " inputs", reasoning_details: [text(" inputs before")] },
				{ reasoning: " before publishing.", reasoning_details: [text(" publishing.")] },
			],
		],
	])("assembles a mirror once when reasoning_details runs ahead by %s", async (_name, deltas) => {
		const { assistant, thinkingDeltas } = await replay(openrouter(), turn(...deltas, call(0, "call_1")));

		expect(thinkingDeltas.join("")).toBe("Review inputs before publishing.");
		expect(assistant.content.filter(block => block.type === "thinking")).toMatchObject([
			{ thinking: "Review inputs before publishing." },
		]);
	});

	it("keeps a mirror's pending space while a third reasoning channel takes the lead", async () => {
		const { assistant, thinkingDeltas } = await replay(
			openrouter(),
			turn(
				{ reasoning_content: "Review" },
				{ reasoning: "Review " },
				{ reasoning_details: [text("Review inputs")] },
				{ reasoning_content: " inputs" },
				{ reasoning: "inputs" },
				call(0, "call_1"),
			),
		);

		expect(thinkingDeltas.join("")).toBe("Review inputs");
		expect(assistant.content.filter(block => block.type === "thinking")).toMatchObject([
			{ thinking: "Review inputs" },
		]);
	});

	it("replays only encrypted and signed entries when the request drops the model's own thinking", () => {
		const target = bifrost("gemini/gemini-2.5-flash");
		const unsigned = { type: "reasoning.text", text: "Plain.", index: 0 };
		const signed = { type: "reasoning.text", text: "Signed.", signature: "text-signature", index: 1 };
		const encrypted = { type: "reasoning.encrypted", signature: "thought-signature", index: 2 };
		const assistant = assistantMessage(
			[
				{
					type: "thinking",
					thinking: "Plain.Signed.",
					thinkingSignature: JSON.stringify({ reasoningDetails: [unsigned, signed, encrypted] }),
				},
				{ type: "text", text: "Done." },
			],
			{ provider: target.provider, model: target.id },
		);

		expect(completionsDropsOwnThinking(target)).toBe(true);
		const replayed = convertMessages(target, userContext("q", { messages: [assistant] }), target.compat);
		expect(replayed.find(message => message.role === "assistant")).toMatchObject({
			reasoning_details: [signed, encrypted],
		});
	});

	it.each([{ data: "encrypted-blob" }, { signature: "encrypted-blob" }])(
		"still replays a tool call's encrypted entry (%j) when redaction rewrites the thinking text",
		async blob => {
			const encrypted = { type: "reasoning.encrypted", id: "call_1", ...blob, format, index: 1 };
			const { replayed } = await replay(
				openrouter(),
				turn(
					{ role: "assistant", ...mirrored(`Authenticate with ${token} first.`) },
					{ ...call(0, "call_1"), reasoning_details: [encrypted] },
				),
				true,
			);

			// The rewritten text drops the thinking block's envelope; the tool call keeps its signature.
			expect(JSON.stringify(replayed)).not.toContain(token);
			expect(replayed.reasoning_details).toEqual([encrypted]);
		},
	);

	// The first block holds entries covering both blocks' text, so a rewrite of the later
	// block (credential redaction) means none of them can replay.
	// OpenRouter mirrors its `reasoning` string into the entries; Bifrost sends only the entries.
	it.each([
		["redaction, mirrored", mirrored, `Use ${token} now.`, token],
		[
			"redaction, details only",
			(value: string) => ({ reasoning_details: [text(value)] }),
			`Use ${token} now.`,
			token,
		],
	] as const)(
		"drops the turn's reasoning_details when %s rewrites a later thinking block",
		async (_label, reasoning, later, secret) => {
			const { assistant, replayed } = await withCredentialRedaction(true, () =>
				replayToolTurn(
					openrouter(),
					turn(
						{ role: "assistant", ...reasoning("Plan.") },
						{ content: "Working." },
						reasoning(later),
						call(0, "call_1"),
					),
					{ restore: true },
				),
			);

			expect(assistant.content.map(block => block.type)).toEqual(["thinking", "text", "thinking", "toolCall"]);
			expect(JSON.stringify(replayed)).not.toContain(secret);
			expect(replayed.reasoning_details).toBeUndefined();
		},
	);

	it("does not replay the encrypted entry of a call whose arguments redaction rewrote", async () => {
		const rewritten = { type: "reasoning.encrypted", id: "call_1", data: "blob-1", format, index: 1 };
		const untouched = { type: "reasoning.encrypted", id: "call_2", data: "blob-2", format, index: 2 };
		const { replayed } = await replay(
			openrouter(),
			turn(
				{ role: "assistant", ...mirrored("Write the file.") },
				{
					...call(0, "call_1", "write", JSON.stringify({ content: `TOKEN=${token}` })),
					reasoning_details: [rewritten],
				},
				{ ...call(1, "call_2"), reasoning_details: [untouched] },
			),
			true,
		);

		// A signature issued for the raw arguments must not ride on the rewritten ones.
		expect(JSON.stringify(replayed)).not.toContain(token);
		expect(replayed.reasoning_details).toEqual([untouched]);
		expect(replayed.tool_calls).toMatchObject([{ id: "call_1" }, { id: "call_2" }]);
	});

	it("still replays encrypted entries persisted on tool calls by earlier versions", async () => {
		const detail = { type: "reasoning.encrypted", data: "encrypted-blob", id: "call_1", index: 0 };
		const persisted: AssistantMessage = assistantMessage(
			[
				{
					type: "toolCall",
					id: "call_1",
					name: "get_weather",
					arguments: { city: "Paris" },
					thoughtSignature: JSON.stringify({ perCall: detail }),
				},
			],
			{ provider: "openrouter", model: "google/gemini-3-pro-preview" },
		);
		const { fetch } = await runStream(
			openrouter(),
			userContext("q", {
				messages: [userContext().messages[0]!, persisted, toolResult("call_1", "18C", { toolName: "get_weather" })],
			}),
			[deltaStream([{ content: "done" }])],
		);

		expect(fetch.bodies[0]?.messages[1]?.reasoning_details).toEqual([detail]);
	});

	it("keeps an encrypted-only turn empty so it still counts as an empty stop", async () => {
		// acceptEmptyResponse skips the provider's own backoff retries of the empty turn.
		const { result } = await runStream(
			openrouter(),
			userContext(),
			[
				deltaStream([
					{ role: "assistant", reasoning_details: [{ type: "reasoning.encrypted", data: "blob", index: 0 }] },
				]),
			],
			{ acceptEmptyResponse: true },
		);

		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([]);
	});
});
