// Regression for #3458: models occasionally emit a `toolCall` with an empty or
// invalid `name`. The malformed block + its error tool-result would otherwise be
// replayed on every request, 400'ing the session. `transformMessages` is the
// canonical sanitize boundary every provider passes through.
import { describe, expect, it } from "bun:test";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { AssistantMessage, Message, Model, ToolCall } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const model = testModel("anthropic-messages", "anthropic", "claude-sonnet-4-5", {
	baseUrl: "https://api.anthropic.com",
});
const googleModel = testModel("google-generative-ai", "google", "gemini-2.5-pro", {
	baseUrl: "https://generativelanguage.googleapis.com",
	reasoning: false,
});

const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });
const call = (id: string, name: string): ToolCall => ({ type: "toolCall", id, name, arguments: {} });
const notFound = (id: string) => toolResultMessage(id, "Tool  not found", { toolName: "", isError: true });

/** Single tool-use turn calling `calls`, each answered by a result, then a follow-up. */
function callTurn(calls: ToolCall[]): Message[] {
	return [
		user("go"),
		assistantMessage(calls),
		...calls.map(c => toolResultMessage(c.id, `result ${c.id}`)),
		user("continue"),
	];
}

function survivors(messages: Message[], target: Model<"anthropic-messages" | "google-generative-ai"> = model) {
	const transformed = transformMessages(messages, target);
	return {
		transformed,
		callIds: transformed
			.flatMap(m => (m.role === "assistant" ? m.content.filter(b => b.type === "toolCall") : []))
			.map(c => c.id),
		results: transformed.flatMap(m => (m.role === "toolResult" ? [m] : [])),
	};
}

describe("transformMessages drops malformed tool calls", () => {
	it("removes an empty-name call and its result, keeping surviving content and valid siblings", () => {
		const { transformed, callIds, results } = survivors([
			user("Help me out"),
			assistantMessage([
				{ type: "text", text: "Working on it." },
				call("call_empty", ""),
				call("call_real", "read"),
			]),
			notFound("call_empty"),
			toolResultMessage("call_real", "file contents"),
			user("continue"),
		]);

		expect(callIds).toEqual(["call_real"]);
		expect(results.map(r => r.toolCallId)).toEqual(["call_real"]);
		expect(transformed.find((m): m is AssistantMessage => m.role === "assistant")?.content).toEqual([
			{ type: "text", text: "Working on it." },
			call("call_real", "read"),
		]);
		expect(transformed.at(-1)).toMatchObject({ role: "user", content: "continue" });
	});

	it("treats an empty tool-call id as malformed", () => {
		const { callIds, results } = survivors(callTurn([call("", "read"), call("call_keep", "read")]));
		expect(callIds).toEqual(["call_keep"]);
		expect(results.map(r => [r.toolCallId, r.content])).toEqual([
			["call_keep", [{ type: "text", text: "result call_keep" }]],
		]);
	});

	it("drops the whole assistant turn when only the malformed tool call was emitted", () => {
		const { transformed } = survivors([
			user("Help me out"),
			assistantMessage([call("bad", "   ")]),
			notFound("bad"),
			user("继续"),
		]);
		expect(transformed.map(m => m.role)).toEqual(["user", "user"]);
	});

	it("drops calls whose name carries invocation text or exceeds 128 chars, with their paired results", () => {
		const { callIds, results } = survivors(
			callTurn([
				call("call_script", "eval>\n<code>\nprint('hi')"),
				call("call_nul", 'bash\0arg_key="command"\0arg_value="ls"'),
				call("call_spaced", 'bash command="ls -la"'),
				call("call_oversized", "t".repeat(129)),
				call("call_longest", "t".repeat(128)),
				call("call_real", "read"),
			]),
		);
		expect(callIds).toEqual(["call_longest", "call_real"]);
		expect(results.map(r => r.toolCallId)).toEqual(["call_longest", "call_real"]);
	});

	// Regression for #15839: models invent tool names from internal URL schemes
	// (`proc://*`). Strict targets reject `.` or `:`, while Google accepts them.
	it("drops invalid tool names and results for the target's charset", () => {
		const messages = callTurn([
			call("call_proc", "proc://*"),
			call("call_history", "history://0-Sub"),
			call("call_unicode", "lées"),
			call("call_google", "ns.tool:v1"),
			call("call_digit", "2invalid"),
		]);
		const google = survivors(messages, googleModel);
		expect(google.callIds).toEqual(["call_google"]);
		expect(google.results.map(r => r.toolCallId)).toEqual(["call_google"]);
		const strict = survivors(messages);
		expect(strict.callIds).toEqual(["call_digit"]);
		expect(strict.results.map(r => r.toolCallId)).toEqual(["call_digit"]);
	});

	it("keeps function names only within the Google function-name length limit", () => {
		const messages = callTurn([
			call("call_64", "t".repeat(64)),
			call("call_65", "t".repeat(65)),
			call("call_129", "t".repeat(129)),
		]);
		expect(survivors(messages, googleModel).callIds).toEqual(["call_64", "call_65"]);
	});

	// A Gemini call cut off as `malformed_tool_call` persists as its parse
	// diagnostic; replayed, Gemini reads it as a call it really made.
	const unparsed: ToolCall = {
		type: "toolCall",
		id: "call_task",
		name: "task",
		arguments: { __parseError: "Unterminated string", __rawJson: '{"context":"# Goal' },
	};
	const notRun = (id: string) =>
		toolResultMessage(id, "Tool call was not executed because the provider stream ended with an error", {
			isError: true,
		});
	const failedGeminiTurn = (calls: ToolCall[]) =>
		assistantMessage([{ type: "thinking", thinking: "Dispatching the edit and the task." }, ...calls], {
			api: "google-generative-ai",
			provider: "google",
			model: "gemini-2.5-pro",
			stopReason: "error",
		});

	it("drops a call whose arguments never parsed, with its result, only for Gemini", () => {
		const messages = [
			user("go"),
			failedGeminiTurn([call("call_edit", "edit"), unparsed]),
			notRun("call_edit"),
			notRun("call_task"),
			user("continue"),
		];
		const gemini = survivors(messages, googleModel);
		expect(gemini.callIds).toEqual(["call_edit"]);
		expect(gemini.results.map(r => r.toolCallId)).toEqual(["call_edit"]);
		expect(survivors(messages).callIds).toEqual(["call_edit", "call_task"]);
	});

	it("drops a failed Gemini turn left with only its thinking", () => {
		const { transformed } = survivors(
			[user("go"), failedGeminiTurn([unparsed]), notRun("call_task"), user("continue")],
			googleModel,
		);
		expect(transformed.map(m => m.role)).toEqual(["user", "user"]);
	});

	// PR #3459 review: a tool-call id can repeat across history (composite Responses
	// ids). Only the malformed occurrence's result may be dropped — whether it has a
	// result or never got one — so the valid sibling's real output reaches the wire.
	it.each([
		["with its own error result", [notFound("toolu_dup")]],
		["without a result", []],
	])("keeps the valid reuse of an id whose malformed occurrence ended %s", (_, malformedResult) => {
		const { callIds, results } = survivors([
			user("first read"),
			assistantMessage([call("toolu_dup", "")]),
			...malformedResult,
			user("second read"),
			assistantMessage([{ type: "toolCall", id: "toolu_dup", name: "read", arguments: { path: "foo" } }]),
			toolResultMessage("toolu_dup", "real file contents"),
			user("thanks"),
		]);
		expect(callIds).toHaveLength(1);
		// Assert by content: dedup may rename the surviving id after sanitizing.
		expect(results.map(r => [r.toolName, r.content])).toEqual([
			["read", [{ type: "text", text: "real file contents" }]],
		]);
	});
});

it("transformMessages drops assistant images from provider replay, keeping text", () => {
	const transformed = transformMessages(
		[
			user("Draw a dot"),
			assistantMessage([
				{ type: "text", text: "Here it is." },
				{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
			]),
		],
		model,
	);
	expect(transformed[1]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "Here it is." }] });
});
