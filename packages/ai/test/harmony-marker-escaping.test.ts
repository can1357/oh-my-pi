import { describe, expect, it } from "bun:test";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { ResponseInput } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage, Message, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { createCodexModel } from "./helpers";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

// Literal Harmony analysis-channel marker. openai-codex/gpt-oss reject any request whose input carries this
// reserved control-token spelling as data (invalid_prompt / "Request blocked"), permanently poisoning the session.
const MARKER = "<|channel|>analysis";
const ESCAPED = "<\\|channel\\|>analysis";
// ESCAPED as it appears inside a JSON `function_call.arguments` document (the backslash doubles).
const ESCAPED_JSON = "<\\\\|channel\\\\|>analysis";

const responsesModel = (provider: string, id: string, spec: Partial<ModelSpec<"openai-responses">> = {}) =>
	testModel("openai-responses", provider, id, spec);
const gptOss = responsesModel("openai", "gpt-oss-120b", { baseUrl: "https://api.openai.com/v1" });
const claude = responsesModel("openrouter", "claude-sonnet-4", { baseUrl: "https://openrouter.ai/api/v1" });
const codex = () => createCodexModel("gpt-oss-120b");
const codexTurn = (content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}) =>
	assistantMessage(content, {
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-oss-120b",
		stopReason: "stop",
		...extra,
	});

function poisonedHistory(): Message[] {
	return [
		{ role: "user", timestamp: 0, content: `please summarize ${MARKER} marker` },
		codexTurn([{ type: "toolCall", id: "call_1", name: "grep", arguments: { pattern: "channel" } }]),
		toolResultMessage("call_1", `omp://toolconv/harmony.md: ${MARKER}\nmore docs`, { toolName: "grep" }),
	];
}

/** A user turn replaying stored native-history `items` verbatim via providerPayload. */
function replayedUser(items: unknown[]): Message {
	return {
		role: "user",
		timestamp: 0,
		content: "continue",
		providerPayload: createOpenAIResponsesHistoryPayload("openai", items as never),
	};
}

/** Flatten every free-text field an openai-responses input item can carry. */
function collectWireText(items: ResponseInput): string {
	const parts: string[] = [];
	for (const item of items) {
		const record: Record<string, unknown> = { ...item };
		for (const key of ["output", "arguments", "input", "content"] as const) {
			const value = record[key];
			if (typeof value === "string") parts.push(value);
			else if (key === "content" && Array.isArray(value)) {
				for (const part of value) if (typeof part?.text === "string") parts.push(part.text);
			}
		}
	}
	return parts.join("\n");
}

function responsesWire(model: Model<"openai-responses">, messages: Message[]): string {
	return collectWireText(
		buildResponsesInput({
			model,
			context: { messages },
			strictResponsesPairing: false,
			supportsImageDetailOriginal: false,
			nativeHistory: { replay: true, filterReasoning: false },
		}),
	);
}

function expectEscaped(wire: string): void {
	expect(wire).toContain(ESCAPED);
	expect(wire).not.toContain(MARKER);
}

describe("Harmony control-token escaping at the request boundary", () => {
	it("escapes markers in codex user text and tool results without mutating persisted history", () => {
		const messages = poisonedHistory();
		expectEscaped(collectWireText(convertCodexResponsesMessages(codex(), { messages })));
		expect(messages).toEqual(poisonedHistory());
	});

	it.each<[string, Model<"openai-responses">, boolean]>([
		["harmony models", gptOss, true],
		["non-harmony models (anthropic family)", claude, false],
		// The catalog id carries lineage while requestModelId is an opaque Azure deployment name.
		[
			"deployment aliases with resolved gpt-oss identity",
			responsesModel("azure", "gpt-oss-120b", {
				requestModelId: "my-azure-deployment",
				baseUrl: "https://example.openai.azure.com",
			}),
			true,
		],
	])("the shared openai-responses builder escapes for %s: %p", (_label, model, escaped) => {
		const wire = responsesWire(model, poisonedHistory());
		if (escaped) expectEscaped(wire);
		else expect(wire).toContain(MARKER);
	});

	// Stored turns replayed via providerPayload bypass convertResponsesInputContent entirely.
	it.each([
		[
			"typed message and function_call_output items",
			[
				{ type: "message", role: "user", content: [{ type: "input_text", text: `stored ${MARKER} turn` }] },
				{ type: "function_call_output", call_id: "call_x", output: `tool said ${MARKER}` },
			],
		],
		// Documented EasyInputMessage shape `{ role, content }` with no `type`, persisted verbatim by the responses server.
		[
			"EasyInputMessage items without a type",
			[{ role: "user", content: [{ type: "input_text", text: `typeless ${MARKER} turn` }] }],
		],
	])("escapes replayed native-history %s", (_label, items) => {
		expectEscaped(responsesWire(gptOss, [replayedUser(items)]));
	});

	it("escapes model-authored tool-call arguments in replayed codex assistant history", () => {
		// The model wrote an article *about* Harmony: its stored function_call arguments legitimately carry the marker.
		const storedArguments = JSON.stringify({ path: "post.md", content: `intro ${MARKER} outro` });
		const assistant = codexTurn([{ type: "toolCall", id: "call_w", name: "write", arguments: { path: "post.md" } }], {
			providerPayload: createOpenAIResponsesHistoryPayload("openai-codex", [
				{ type: "function_call", call_id: "call_w", name: "write", arguments: storedArguments },
			]),
		});
		const items = convertCodexResponsesMessages(codex(), {
			messages: [assistant, toolResultMessage("call_w", "wrote post.md", { toolName: "write" })],
		});
		expect(collectWireText(items)).not.toContain(MARKER);
		// Arguments stay a valid JSON document that decodes to the inert spelling.
		const argumentsOnWire = items.findLast(item => item.type === "function_call")?.arguments ?? "";
		expect(argumentsOnWire).toContain(ESCAPED_JSON);
		expect(JSON.parse(argumentsOnWire).content).toContain(ESCAPED);
	});

	// Without native providerPayload: the block re-encode path used by full-transcript retries and cross-provider fallback.
	it("escapes assistant fallback text and tool-call arguments for harmony models, not for others", () => {
		const content: AssistantMessage["content"] = [
			{ type: "text", text: `draft ${MARKER} section` },
			{ type: "toolCall", id: "call_2", name: "write", arguments: { content: `body ${MARKER}` } },
		];
		const result = toolResultMessage("call_2", "ok", { toolName: "write" });
		const wire = collectWireText(convertCodexResponsesMessages(codex(), { messages: [codexTurn(content), result] }));
		expectEscaped(wire);
		expect(wire).toContain(ESCAPED_JSON);

		const foreign = assistantMessage(content.slice(1), {
			api: "openai-responses",
			provider: "openrouter",
			model: "claude-sonnet-4",
			stopReason: "stop",
		});
		expect(responsesWire(claude, [foreign, result])).toContain(MARKER);
	});
});
