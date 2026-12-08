import { describe, expect, it } from "bun:test";
import { ThinkingFenceStripper } from "@oh-my-pi/pi-ai/dialect/thinking-fence-strip";
import { consumeGoogleStream } from "@oh-my-pi/pi-ai/providers/google-shared";
import type { GenerateContentResponse, Part } from "@oh-my-pi/pi-ai/providers/google-types";
import type { AssistantMessageEvent } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { assistantMessage } from "./helpers/tai8";
import { geminiModel } from "./helpers/uai7";

// Regression for #8719: Gemini thought summaries occasionally emit a bare
// ```thinking / ``````thinking opener line as a between-summary delimiter.
// It must never reach the persisted thinking text or the streamed thinking_delta.

const feed = (stripper: ThinkingFenceStripper, chunks: string[]): string =>
	chunks.map(chunk => stripper.push(chunk)).join("") + stripper.flush();

describe("ThinkingFenceStripper", () => {
	it.each<[string, string[], string]>([
		["a bare thinking opener", ["a\n```thinking\nb\n"], "a\nb\n"],
		["a long backtick run", ["a\n``````thinking\nb\n"], "a\nb\n"],
		["a reasoning opener", ["```reasoning\nx"], "x"],
		["a split opener", ["intro\n``", "````thin", "king\nrest"], "intro\nrest"],
		["a trailing opener without a newline", ["done\n``````thinking"], "done\n"],
	])("strips %s", (_name, chunks, expected) => {
		expect(feed(new ThinkingFenceStripper(), chunks)).toBe(expected);
	});

	it.each(["look:\n```rs\nlet x = 1;\n```\ndone\n", "I should emit a ```thinking block here.\n", "    ```thinking\n"])(
		"preserves markdown, inline and indented near-misses (%j)",
		body => {
			expect(feed(new ThinkingFenceStripper(), [body])).toBe(body);
		},
	);
});

const vertexModel = geminiModel("google-vertex", { id: "gemini-3.7-flash", reasoning: true });

/**
 * Drive `consumeGoogleStream` over fabricated chunks (each an array of parts)
 * and return the persisted thinking text plus the concatenated thinking deltas.
 */
async function runThinking(chunks: Part[][]) {
	const output = assistantMessage([], { api: vertexModel.api, provider: vertexModel.provider, model: vertexModel.id });
	const stream = new AssistantMessageEventStream();
	const streamed: string[] = [];
	const collecting = (async () => {
		for await (const event of stream as AsyncIterable<AssistantMessageEvent>) {
			if (event.type === "thinking_delta") streamed.push(event.delta);
		}
	})();

	async function* googleStream(): AsyncGenerator<GenerateContentResponse> {
		for (const parts of chunks) {
			yield { candidates: [{ content: { parts } }] } as unknown as GenerateContentResponse;
		}
		yield { candidates: [{ finishReason: "STOP" }] } as unknown as GenerateContentResponse;
	}

	await consumeGoogleStream({ googleStream: googleStream(), output, stream, model: vertexModel, options: undefined });
	stream.end(output);
	await collecting;

	const block = output.content.find(b => b.type === "thinking");
	return {
		thinking: block?.thinking ?? "",
		streamed: streamed.join(""),
		visible: output.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join(""),
	};
}

describe("consumeGoogleStream leaked thinking-fence delimiter (#8719)", () => {
	it("heals a leaked ```thinking delimiter out of persistence and streaming", async () => {
		const { thinking, streamed } = await runThinking([
			[{ text: "Investigating the return type.\n", thought: true }],
			[{ text: "``````thinking\n**Investigating Adapter Host Logic**\n", thought: true }],
			[{ text: "The host owns the loop.", thought: true }],
		]);
		const expected = "Investigating the return type.\n**Investigating Adapter Host Logic**\nThe host owns the loop.";
		expect(thinking).toBe(expected);
		expect(streamed).toBe(expected);
	});

	it("does not strip the same idiom from visible (non-thought) text", async () => {
		const text = "here:\n```thinking\nx\n";
		const { thinking, visible } = await runThinking([[{ text, thought: false }]]);
		expect(thinking).toBe("");
		expect(visible).toBe(text);
	});
});
