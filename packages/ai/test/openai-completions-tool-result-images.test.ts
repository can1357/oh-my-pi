import { describe, expect, it } from "bun:test";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { NON_VISION_IMAGE_PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { ImageContent, Message, Model, ToolCall } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { nestedChain, nestedChainJson } from "./helpers/deep-nesting";
import { assistantMessage, completionsModel, genericCompat, gpt4oMini, toolResult } from "./helpers/tai8";

const vision: Model<"openai-completions"> = { ...gpt4oMini, input: ["text", "image"] };
const png = (data = "ZmFrZQ=="): ImageContent => ({ type: "image", data, mimeType: "image/png" });
const imageParts = (content: unknown) =>
	(Array.isArray(content) ? (content as Array<{ type: string }>) : []).filter(part => part.type === "image_url");
const dataUri = { type: "image_url", image_url: { url: "data:image/png;base64,ZmFrZQ==" } };
const imageModel = (
	id: string,
	provider = "alibaba-token-plan",
	baseUrl = "https://dashscope.aliyuncs.com/compatible-mode/v1",
) => completionsModel({ id, provider, baseUrl, input: ["text", "image"] });
const convert = (model: Model<"openai-completions">, ...messages: Message[]) =>
	convertMessages(model, { messages }, genericCompat);
const callTurn = (...calls: Array<Partial<ToolCall>>) =>
	assistantMessage(
		calls.map((call, index) => ({ type: "toolCall", id: `tool-${index + 1}`, name: "read", arguments: {}, ...call })),
	);
const imageResult = (id = "tool-1", image = png()) =>
	toolResult(id, "Read image file [image/png]", {
		toolName: "read",
		content: [
			{ type: "text", text: "Read image file [image/png]" },
			{ ...image, detail: "original" },
		],
	});
const userWithImage = (text: string, image: ImageContent = png()): Message => ({
	role: "user",
	content: [{ type: "text", text }, image],
	timestamp: 0,
});

/** Converts a screenshot turn plus a tool-result image and asserts both images were replaced by placeholders. */
function expectImagesStripped(model: Model<"openai-completions">): void {
	const messages = convert(model, userWithImage("Take a screenshot"), callTurn({}), imageResult());
	expect(JSON.stringify(messages)).not.toContain("image_url");
	expect(messages[0]?.content).toEqual([
		{ type: "text", text: "Take a screenshot" },
		{ type: "text", text: NON_VISION_IMAGE_PLACEHOLDER },
	]);
	// The tool-result image folds into the tool text rather than a follow-up multimodal turn.
	const tool = messages.find(message => message.role === "tool");
	expect(tool?.content).toEqual(expect.stringContaining(NON_VISION_IMAGE_PLACEHOLDER));
}

describe("openai-completions convertMessages", () => {
	it("serializes Cerebras gemma image inputs as Chat Completions data URIs", () => {
		const messages = convert(
			imageModel("gemma-4-31b", "cerebras", "https://api.cerebras.ai/v1"),
			userWithImage("shapes?"),
		);
		expect<unknown>(messages).toEqual([{ role: "user", content: [{ type: "text", text: "shapes?" }, dataUri] }]);
	});

	it("batches tool-result images without unsupported original-detail metadata", () => {
		const messages = convert(
			vision,
			{ role: "user", content: "Read", timestamp: 0 },
			callTurn({}, {}),
			imageResult("tool-1"),
			imageResult("tool-2"),
		);
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "tool", "tool", "user"]);
		expect(imageParts(messages.at(-1)?.content)).toEqual([dataUri, dataUri]);
	});

	it("serializes assistant tool-call turns with string content for strict OpenAI-compatible backends", () => {
		const messages = convert(gpt4oMini, callTurn({}), toolResult("tool-1", "", { toolName: "read" }));
		expect(messages[0]).toMatchObject({ role: "assistant", content: "", tool_calls: [{ id: "tool-1" }] });
	});

	// Responses composite ids are `{call_id}|{item_id}`; a missing call_id leaves `|fc_…`, which
	// survives the malformed-call sanitizer but normalizes to empty, so a stable `call_` fallback
	// must be minted and the matching tool result remapped onto it.
	it("generates fallback tool_call_id values when assistant/tool IDs normalize to empty", () => {
		const id = "|fc_readme";
		const assistant = { ...callTurn({ id }), api: "openai-responses" } as const;
		const messages = convert(gpt4oMini, assistant, toolResult(id, "done", { toolName: "read" }));
		const generated = (messages[0] as { tool_calls: Array<{ id: string }> }).tool_calls[0]?.id;
		expect(generated).toStartWith("call_");
		expect(generated).not.toContain("|");
		expect(messages[1]).toMatchObject({ role: "tool", tool_call_id: generated });
	});

	it("serializes string tool arguments into valid JSON objects", () => {
		const messages = convert(
			gpt4oMini,
			callTurn({ arguments: '{"path":"README.md"}' as unknown as ToolCall["arguments"] }),
		);
		const args = (messages[0] as { tool_calls: Array<{ function: { arguments: string } }> }).tool_calls[0]?.function
			.arguments;
		expect(JSON.parse(args ?? "")).toEqual({ path: "README.md" });
	});

	it("replays tool arguments nested past JSON.stringify's reach whole, as an object or as JSON text", () => {
		const replayed = (args: unknown) => {
			const messages = convert(
				gpt4oMini,
				{ role: "user", content: "Read README", timestamp: 0 },
				callTurn({ arguments: args as ToolCall["arguments"] }),
			);
			const assistantParam = messages.find(message => message.role === "assistant") as
				| { role: "assistant"; tool_calls?: Array<{ function: { arguments: string } }> }
				| undefined;
			return assistantParam?.tool_calls?.[0]?.function.arguments;
		};
		expect(replayed(nestedChain())).toBe(nestedChainJson());
		expect(replayed(nestedChainJson())).toBe(nestedChainJson());
	});

	// Issue #1859: text-only Qwen on consumer DashScope 400s on any `image_url` part even when
	// `model.input` wrongly claims vision. DeepSeek rejects `image_url` outright.
	it.each([
		["qwen3.7-max", "alibaba-token-plan", "https://dashscope.aliyuncs.com/compatible-mode/v1"],
		["deepseek-v4-pro", "deepseek", "https://api.deepseek.com/v1"],
		// V4.0 Flash weights; DeepSeek's own API serves this id with V4.1 Flash.
		["deepseek-v4-flash", "fireworks", "https://api.fireworks.ai/inference/v1"],
		["deepseek-chat", "deepseek", "https://api.deepseek.com"],
		["deepseek-reasoner", "deepseek", "https://api.deepseek.com"],
		["deepseek-ai/DeepSeek-V4-Pro", "litellm", "https://llm-proxy.example.com/v1"],
		// `vision` inside `revision` / `provisioned` is a substring, not a multimodal token.
		["deepseek-r1-revision-0528", "litellm", "https://llm-proxy.example.com/v1"],
		["deepseek-v4-provisioned", "litellm", "https://llm-proxy.example.com/v1"],
	])("strips image_url content for text-only %s", (id, provider, baseUrl) => {
		expectImagesStripped(imageModel(id, provider, baseUrl));
	});

	// Counter-cases: multimodal Qwen without `vl` in the name, Qwen-Max from 3.8 on (#8305,
	// including 3.10 which a decimal compare would sort below 3.8).
	it.each(["qwen3.7-plus", "qwen-vl-max", "qwen3.8-max", "qwen3.8-max-preview", "qwen3.10-max"])(
		"preserves tool-result image_url for DashScope multimodal %s",
		id => {
			const messages = convert(
				imageModel(id),
				{ role: "user", content: "Read", timestamp: 0 },
				callTurn({}),
				imageResult(),
			);
			expect(messages.at(-1)?.role).toBe("user");
			expect(imageParts(messages.at(-1)?.content)).toHaveLength(1);
		},
	);

	// DeepSeek's API serves both retired V4.0 Flash ids with the multimodal V4.1 Flash.
	it.each([
		["the DeepSeek OCR model", imageModel("deepseek/deepseek-ocr-2", "novita", "https://api.novita.ai/openai/v1")],
		[
			"deepseek-v4-flash-vision-exp",
			getBundledModel("deepseek", "deepseek-v4-flash-vision-exp") as Model<"openai-completions">,
		],
		["bundled deepseek-v4-flash", getBundledModel("deepseek", "deepseek-v4-flash") as Model<"openai-completions">],
	])("preserves image_url for %s", (_name, model) => {
		expect<unknown>(convert(model, userWithImage("Describe"))).toEqual([
			{ role: "user", content: [{ type: "text", text: "Describe" }, dataUri] },
		]);
	});
});

describe("openai-completions unresolved blob image refs", () => {
	const BLOB_REF = `blob:sha256:${"a".repeat(64)}`;
	const omitted = "[image omitted: unresolved blob reference]";

	it("degrades a user-message blob ref without a url to a placeholder", () => {
		expect(convert(vision, userWithImage("look", png(BLOB_REF)))).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{ type: "text", text: omitted },
				],
			},
		]);
	});

	it("keeps a user-message url when blob data is unresolved", () => {
		const messages = convert(
			vision,
			userWithImage("look", { ...png(BLOB_REF), url: "https://cdn.example/shot.png" }),
		);
		expect(messages[0]?.content).toContainEqual({
			type: "image_url",
			image_url: { url: "https://cdn.example/shot.png" },
		});
		expect(JSON.stringify(messages)).not.toContain(BLOB_REF);
	});

	it("degrades a tool-result blob ref without a url to a placeholder", () => {
		const messages = convert(vision, callTurn({}), imageResult("tool-1", png(BLOB_REF)));
		expect(JSON.stringify(messages)).not.toContain(BLOB_REF);
		expect(JSON.stringify(messages.find(message => message.role === "user"))).toContain(omitted);
	});
});
