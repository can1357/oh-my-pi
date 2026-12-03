import { describe, expect, test } from "bun:test";
import { serializeConversation, serializeConversationForSummary } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { DEEP_LEVELS, nestedChain, nestedChainJson } from "../../ai/test/helpers/deep-nesting";
import { createAssistantMessage } from "./helpers";

const assistant = (...content: AssistantMessage["content"]): Message => createAssistantMessage(content);
const search = (id: string, pattern: string) => ({
	type: "toolCall" as const,
	id,
	name: "search",
	arguments: { pattern },
});
const thinking = (text: string) => ({ type: "thinking" as const, thinking: text });
const text = (value: string) => ({ type: "text" as const, text: value });

function toolResult(toolCallId: string, output: string, extra: Partial<ToolResultMessage> = {}): Message {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "search",
		content: [text(output)],
		isError: false,
		timestamp: 0,
		...extra,
	};
}

describe("serializeConversation", () => {
	test("skips a useless-flagged tool call/result pair but keeps its sibling", () => {
		const out = serializeConversation([
			assistant(search("c-keep", "alpha"), search("c-drop", "zzz_nothing")),
			toolResult("c-keep", "alpha match found in src/alpha.ts"),
			toolResult("c-drop", "No matches found", { useless: true }),
		]);

		expect(out).toContain('search(pattern="alpha")');
		expect(out).toContain("alpha match found in src/alpha.ts");
		expect(out).not.toContain("zzz_nothing");
		expect(out).not.toContain("No matches found");
	});

	test("error results stay serialized even when flagged useless", () => {
		const out = serializeConversation([
			assistant(search("c-err", "beta")),
			toolResult("c-err", "grep crashed", { useless: true, isError: true }),
		]);

		expect(out).toContain('search(pattern="beta")');
		expect(out).toContain("[Tool Result]: grep crashed");
	});

	test("renders native dialect transcripts when a dialect is provided", () => {
		const out = serializeConversation(
			[assistant(text("Searching."), search("c-native", "gamma")), toolResult("c-native", "gamma match found")],
			"anthropic",
		);

		expect(out).toContain("\n\nAssistant:");
		expect(out).toContain("<function_calls>");
		expect(out).toContain("<function_results>");
		expect(out).not.toContain("[Tool Call]:");
		expect(out).not.toContain("[Assistant tool calls]:");
	});

	test("Harmony: summary serialization escapes control tokens; native serialization keeps them", () => {
		const messages = [assistant(thinking("Inspect the failing compaction path."), text("The final answer."))];

		const summary = serializeConversationForSummary(messages, "harmony");
		expect(summary).not.toContain("<|channel|>analysis");
		expect(summary).not.toContain("<|message|>");
		expect(summary).toContain("<\\|channel\\|>analysis");
		expect(summary).toContain("<\\|channel\\|>final");
		expect(summary).toContain("Inspect the failing compaction path.");
		expect(summary).toContain("The final answer.");

		const native = serializeConversation(messages, "harmony");
		expect(native).toContain("<|channel|>analysis");
		expect(native).toContain("<|message|>Inspect the failing compaction path.");
		expect(native).toContain("<|channel|>final");
		expect(native).toContain("The final answer.");
	});

	test("native dialect serialization drops empty assistants left by useless calls", () => {
		const out = serializeConversation(
			[assistant(search("c-drop", "zzz_nothing")), toolResult("c-drop", "No matches found", { useless: true })],
			"harmony",
		);
		expect(out).toBe("");
	});

	test("strips assistant reasoning when the reader's classifier refuses CoT but keeps text and tool calls", () => {
		const reasoning = "PRIVATE chain of thought that must not be replayed to Claude";
		const out = serializeConversation(
			[assistant(thinking(reasoning), text("The visible answer."), search("c1", "delta"))],
			"anthropic",
			true,
		);

		expect(out).not.toContain(reasoning);
		expect(out).not.toContain("<thinking>");
		expect(out).toContain("The visible answer.");
		expect(out).toContain("<function_calls>");
	});

	test("keeps assistant reasoning when the reader accepts replayed CoT", () => {
		const out = serializeConversation([assistant(thinking("kept reasoning"), text("answer"))], "xml");
		expect(out).toContain("kept reasoning");
		expect(out).toContain("<thinking>");
	});
});

describe("serializeConversation — deep arguments", () => {
	// A tool call's arguments are any JSON, as deep as JSON.parse reads; a summary writes each call.
	const deepCall = (): Message[] => [
		assistant({ type: "toolCall", id: "c-deep", name: "read", arguments: { note: nestedChain() } }),
		toolResult("c-deep", "read it"),
	];

	test("writes a tool call whose argument nests past JSON.stringify's reach", () => {
		expect(serializeConversation(deepCall())).toContain(`[Tool Call]: read(note=${nestedChainJson()})`);
	});

	// Summary compaction renders the conversation in the model's dialect; most dialects write arguments as JSON.
	test("renders such a call in a dialect that writes arguments as JSON", () => {
		expect(serializeConversationForSummary(deepCall(), "xml")).toContain(nestedChainJson());
	});

	test("renders such a call in a dialect that writes arguments as Python literals", () => {
		expect(serializeConversationForSummary(deepCall(), "gemini")).toContain(
			`read(note=${'{"next": '.repeat(DEEP_LEVELS)}{"leaf": "bottom"}${"}".repeat(DEEP_LEVELS)})`,
		);
	});

	test("renders such a call in Gemma's argument syntax", () => {
		expect(serializeConversationForSummary(deepCall(), "gemma")).toContain(
			`note:${"{next:".repeat(DEEP_LEVELS)}{leaf:<|"|>bottom<|"|>}${"}".repeat(DEEP_LEVELS)}`,
		);
	});
});
