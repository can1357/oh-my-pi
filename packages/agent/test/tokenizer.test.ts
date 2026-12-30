import { afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import type { Api, AssistantMessage, Model, ProviderSessionState } from "@oh-my-pi/pi-ai";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect/demotion";
import { convertCodexResponsesMessages } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { type OpenAIResponsesOptions, streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { OpenAICompat } from "@oh-my-pi/pi-catalog/types";
import * as natives from "@oh-my-pi/pi-natives";
import { isRecord } from "@oh-my-pi/pi-utils";
import { Agent } from "../src/agent";
import type { SessionMessageEntry } from "../src/compaction/entries";
import { applyShakeRegions, collectShakeRegions, RESCUE_SHAKE_CONFIG } from "../src/compaction/shake";
import { Tokenizer, tokenizerEncodingForModel } from "../src/tokenizer";
import type { AgentMessage } from "../src/types";

afterEach(() => {
	vi.restoreAllMocks();
});

const floored = { excludeEncryptedReasoning: true } as const;
const toolCall = { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } } as const;
const IMAGE = { type: "image", data: "A".repeat(40_000), mimeType: "image/png" };

function bundled<TApi extends Api = Api>(provider: string, id: string): Model<TApi> {
	const model = getBundledModel<TApi>(provider, id);
	if (!model) throw new Error(`Expected bundled ${provider}/${id}`);
	return model;
}

/** An assistant turn `from` produced; only `output` and `reasoningTokens` usage affect counting. */
function turnFrom(
	from: Pick<Model, "api" | "provider" | "id">,
	content: AssistantMessage["content"],
	{
		stopReason = "stop",
		output = 0,
		reasoningTokens,
		providerPayload,
	}: Partial<Pick<AssistantMessage, "stopReason" | "providerPayload">> & {
		output?: number;
		reasoningTokens?: number;
	} = {},
): AssistantMessage {
	return {
		role: "assistant",
		api: from.api,
		provider: from.provider,
		model: from.id,
		content,
		providerPayload,
		usage: {
			input: 0,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: output,
			...(reasoningTokens === undefined ? {} : { reasoningTokens }),
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 0,
	};
}

/** The per-image charge, read back through the tool-result arm that already applied it. */
function imageEstimate(tokenizer: Tokenizer): number {
	return tokenizer.countMessage({
		role: "toolResult",
		toolCallId: "call-probe",
		toolName: "read",
		content: [IMAGE],
		isError: false,
		timestamp: 0,
	} as unknown as AgentMessage);
}

// The catalog resolves model identity once as Model.tokenizer; a wrong row silently skews every
// context-budget and compaction decision.
describe("tokenizerEncodingForModel", () => {
	test.each([
		["claude-v3", natives.Encoding.ClaudeV3],
		["claude-v47", natives.Encoding.ClaudeV47],
		["claude-v5", natives.Encoding.ClaudeV5],
		["claude-v5-sonnet", natives.Encoding.ClaudeV5Sonnet],
		["qwen3", natives.Encoding.Qwen3],
		["deepseek-v3", natives.Encoding.DeepSeekV3],
		["kimi-k2", natives.Encoding.KimiK2],
		["glm5", natives.Encoding.Glm5],
		["qwen2", natives.Encoding.Qwen2],
		["minimax", natives.Encoding.MiniMax],
		["llama4", natives.Encoding.Llama4],
		["o200k", natives.Encoding.O200kBase],
	] as const)("maps catalog tokenizer %s to its native counter", (tokenizer, encoding) => {
		expect(tokenizerEncodingForModel({ tokenizer })).toBe(encoding);
	});

	test("leaves unknown catalog models on the estimate policy", () => {
		expect(tokenizerEncodingForModel({})).toBeNull();
		expect(tokenizerEncodingForModel(undefined)).toBeNull();
	});
});

describe("countTokens", () => {
	test("estimates per mode by default and counts natively in strict mode", () => {
		const tokenizer = new Tokenizer();
		expect(tokenizer.encoding).toBeNull();
		expect(tokenizer.countTokens("hello world")).toBe(3);
		expect(tokenizer.countTokens("hello world", "approximate")).toBe(3);
		expect(tokenizer.countTokens("hello world", "upperbound")).toBe(11);
		expect(tokenizer.countTokens("hello world", "strict")).toBe(2);
	});

	test("keeps each instance's encoding model-scoped", () => {
		// approximate/upperbound skip the encoding under NODE_ENV=test; strict proves isolation.
		const claude = new Tokenizer({ tokenizer: "claude-v47" });
		const qwen = new Tokenizer({ tokenizer: "qwen3" });
		const generic = new Tokenizer({});
		expect([claude.encoding, qwen.encoding, generic.encoding]).toEqual([
			natives.Encoding.ClaudeV47,
			natives.Encoding.Qwen3,
			null,
		]);
		expect(claude.countTokens("hello world", "strict")).not.toBe(generic.countTokens("hello world", "strict"));
	});

	test("counts a model without a known tokenizer family in o200k_base outside the test env", async () => {
		// Addresses and ids, as in reverse-engineering sessions: a bytes/4 guess counts about half of it.
		const text = "0x1a6ba80e4 1914F733-4AF2-3AD7-9061-CA21FFC33841 initWithString: ".repeat(50);
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { Tokenizer } from ${JSON.stringify(path.join(import.meta.dir, "../src/tokenizer"))};
				process.stdout.write(String(new Tokenizer({}).countTokens(${JSON.stringify(text)})));`,
			],
			{ env: { ...process.env, NODE_ENV: "production" }, stdout: "pipe" },
		);
		const counted = Number(await new Response(child.stdout).text());
		expect(await child.exited).toBe(0);
		expect(counted).toBe(natives.countTokens(text, natives.Encoding.O200kBase));
		expect(counted).toBeGreaterThan(Buffer.byteLength(text) / 3);
	});

	test("counts GPT-4 in cl100k_base, not the o200k_base default", () => {
		const text = "Привет, как дела? Сегодня хорошая погода.";
		const counted = new Tokenizer(bundled("openai", "gpt-4")).countTokens(text, "strict");
		expect(counted).toBe(natives.countTokens(text, natives.Encoding.Cl100kBase));
		expect(counted).toBeGreaterThan(natives.countTokens(text, natives.Encoding.O200kBase));
	});

	test("uses the bundled Gemini model's raw-text vocabulary, not a family-wide guess", () => {
		const legacy = new Tokenizer(getBundledModel("google", "gemini-2.5-flash"));
		const flash = new Tokenizer(getBundledModel("google", "gemini-3.5-flash"));
		// Control spellings are ordinary text in the cleaned SentencePiece model,
		// but explicit added tokens in Gemma 4 E4B's tokenizer.json.
		const text = "<bos><eos>";
		expect(legacy.countTokens(text, "strict")).toBe(5);
		expect(flash.countTokens(text, "strict")).toBe(2);
		expect(flash.countTokens(["<bos>", "", "<eos>"], "strict")).toBe(2);
		for (const id of ["gemini-4-argon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-neon"]) {
			const estimated = new Tokenizer(getBundledModel("google", id));
			expect(estimated.countTokens(text, "strict")).toBe(natives.countTokens(text, natives.Encoding.Gemini4));
			expect(estimated.checkTokenBudget(text, 9)).toEqual({ fits: false, tokens: 10, exact: false });
			expect(estimated.checkTokenBudget(text, 10)).toEqual({ fits: true, tokens: 10, exact: false });
		}
	});

	test("counts current fragment values without merging boundaries or retaining mutable arrays", () => {
		const tokenizer = new Tokenizer();
		const fragments = ["hel", "lo", "こんにちは 🌏", "e\u0301\u0000\ud800", ""];
		expect(tokenizer.countTokens([...fragments], "strict")).toBe(natives.countTokens(fragments));
		for (const fragment of fragments) {
			expect(tokenizer.countTokens(fragment, "strict")).toBe(natives.countTokens(fragment));
		}

		const mutate: Array<(list: string[]) => void> = [
			list => {
				list[1] = "changed streaming content";
				list.push("hel");
			},
			list => list.splice(0, 4),
			list => {
				list.length = 0;
			},
		];
		for (const step of mutate) {
			step(fragments);
			expect(tokenizer.countTokens(fragments, "strict")).toBe(natives.countTokens(fragments));
		}
	});

	test("falls back conservatively when native encoding is unknown", () => {
		const nativeCount = vi.spyOn(natives, "countTokens").mockImplementation(() => {
			throw new Error('value "DeepSeekV3" does not match any variant of enum Encoding');
		});
		const tokenizer = new Tokenizer({ tokenizer: "deepseek-v3" });
		expect(tokenizer.countTokens("hello world", "strict")).toBe(11);
		expect(tokenizer.countTokens("hello world", "upperbound")).toBe(11);
		expect(tokenizer.checkTokenBudget("x".repeat(40), 20)).toEqual({ fits: false, tokens: 40, exact: false });
		expect(tokenizer.checkTokenBudget([], -1)).toEqual({ fits: false, tokens: 0, exact: false });

		// A failed native attempt must never seed an "exact" fallback entry.
		nativeCount.mockRestore();
		const exact = natives.countTokens("hello world", tokenizer.encoding);
		expect(tokenizer.countTokens("hello world", "strict")).toBe(exact);
		expect(tokenizer.checkTokenBudget("hello world", 0)).toEqual({ fits: false, tokens: exact, exact: true });
	});

	test("does not swallow unrelated native tokenizer errors", () => {
		vi.spyOn(natives, "countTokens").mockImplementation(() => {
			throw new Error("native tokenizer exploded");
		});
		const tokenizer = new Tokenizer({ tokenizer: "deepseek-v3" });
		expect(() => tokenizer.countTokens("hello world", "strict")).toThrow("native tokenizer exploded");
		expect(() => tokenizer.countTokens(["hello world"], "strict")).toThrow("native tokenizer exploded");
	});
});

// countMessage charges for every part of a message the provider bills; a role or block the switch
// does not name reads as free, and pruning and compaction then plan against a larger window.
describe("countMessage", () => {
	const TEXT = "x".repeat(4000);
	const tokenizer = new Tokenizer();
	const count = (message: unknown) => tokenizer.countMessage(message as AgentMessage);

	test("counts developer messages like the user messages they mirror, images and text included", () => {
		const image = imageEstimate(tokenizer);
		expect(image).toBeGreaterThan(0);
		for (const role of ["user", "developer"]) {
			expect(count({ role, content: TEXT, timestamp: 0 })).toBe(
				count({ role: "user", content: TEXT, timestamp: 0 }),
			);
			expect(count({ role, content: [IMAGE], timestamp: 0 })).toBe(image);
			// The image estimate adds on top of the text beside it.
			expect(count({ role, content: [{ type: "text", text: TEXT }, IMAGE], timestamp: 0 })).toBe(
				count({ role, content: [{ type: "text", text: TEXT }], timestamp: 0 }) + image,
			);
		}
	});

	// A persisted custom message whose content is neither text nor blocks is dropped from every request.
	test("counts 0 for custom content no request carries", () => {
		expect(count({ role: "custom", customType: "note", content: undefined, display: false, timestamp: 0 })).toBe(0);
	});

	test("counts 0 for a custom message no request carries", () => {
		const tokenizer = new Tokenizer();
		const included = {
			role: "custom",
			customType: "note",
			content: TEXT,
			display: true,
			timestamp: 0,
		} as AgentMessage;
		const excluded = { ...included, excludeFromContext: true } as AgentMessage;

		expect(tokenizer.countMessage(included)).toBeGreaterThan(0);
		expect(tokenizer.countMessage(excluded)).toBe(0);
	});
});

// The coding-agent's app roles count what its `convertToLlm` sends for them: a `$` cell or `@file`
// mention counted as free reads a large context as small; a `!!` run no request carries must count 0.
describe("countMessage app roles", () => {
	const COMMAND = "cat build.log";
	const CODE = "print(open('build.log').read())";
	const OUTPUT = "build step finished without warnings\n".repeat(400);
	/** Tokens the rendering's fixed framing (lead-in, fences, `<file>` tags) may add. */
	const FRAMING = 50;
	const tokenizer = new Tokenizer();
	const count = (message: unknown) => tokenizer.countMessage(message as AgentMessage);
	const asUserText = (...texts: string[]) =>
		count({ role: "user", content: texts.map(text => ({ type: "text", text })), timestamp: 0 });
	const execution = (role: "bashExecution" | "pythonExecution", fields: Record<string, unknown> = {}) => ({
		role,
		...(role === "bashExecution" ? { command: COMMAND } : { code: CODE }),
		output: OUTPUT,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 0,
		...fields,
	});
	const fileMention = (files: Array<{ path: string; content: string; image?: unknown }>) => ({
		role: "fileMention",
		files,
		timestamp: 0,
	});

	test.each([
		{ role: "bashExecution", source: COMMAND },
		{ role: "pythonExecution", source: CODE },
	] as const)("$role counts its source and output, and 0 when excluded from context", ({ role, source }) => {
		const content = asUserText(source, OUTPUT);
		const included = count(execution(role));
		expect(included).toBeGreaterThanOrEqual(content);
		expect(included).toBeLessThan(content + FRAMING);
		expect(count(execution(role, { excludeFromContext: true }))).toBe(0);
	});

	test("an @file mention counts each file's path and content", () => {
		const second = "export const answer = 42;\n".repeat(200);
		const content = asUserText("build.log", OUTPUT, "src/answer.ts", second);
		const mention = count(
			fileMention([
				{ path: "build.log", content: OUTPUT },
				{ path: "src/answer.ts", content: second },
			]),
		);
		expect(mention).toBeGreaterThanOrEqual(content);
		expect(mention).toBeLessThan(content + 2 * FRAMING);
	});

	test("charges a bash run's terminal images and an @file image as a user message charges them", () => {
		const image = imageEstimate(tokenizer);
		expect(count(execution("bashExecution", { images: [IMAGE] }))).toBe(count(execution("bashExecution")) + image);
		const screenshot = { path: "screenshot.png", content: "" };
		expect(count(fileMention([{ ...screenshot, image: IMAGE }]))).toBe(count(fileMention([screenshot])) + image);
	});
});

// Ollama chat drops historical assistant thinking even when the stored turn contains it; a false
// compaction floor can discard most of a usable window.
describe("Ollama chat history estimate", () => {
	const model = buildModel({
		id: "deepseek-v4-flash",
		name: "DeepSeek V4 Flash",
		api: "ollama-chat",
		provider: "ollama-cloud",
		baseUrl: "https://ollama.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 8192,
	});
	const replaying = { ...model, compat: { ...model.compat, stripThinkingHistory: false } };
	const content: AssistantMessage["content"] = [
		{ type: "thinking", thinking: "r".repeat(8000), thinkingSignature: "s".repeat(8000) },
		{ type: "text", text: "Done." },
	];
	const turn = turnFrom(model, content, { output: 4000 });

	test("counts foreign thinking demoted into visible Ollama text, without its native signature", () => {
		const foreign = turnFrom({ api: "anthropic-messages", provider: "anthropic", id: "claude-sonnet" }, content, {
			output: 4000,
		});
		const estimate = new Tokenizer(model).countMessage(foreign, floored);
		expect(estimate).toBeGreaterThan(1000);
		expect(new Tokenizer(model).countMessage(foreign)).toBe(estimate);
		expect(new Tokenizer(replaying).countMessage(foreign, floored)).toBe(estimate);
	});

	test("counts only replayed content and recounts after the stripping policy changes", () => {
		const agent = new Agent({ initialState: { model, systemPrompt: [], tools: [], messages: [] } });
		const visibleCount = agent.tokenizer.countMessage({ ...turn, content: [{ type: "text", text: "Done." }] });
		expect(agent.tokenizer.countMessage(turn)).toBe(visibleCount);
		expect(agent.tokenizer.countMessage(turn, floored)).toBe(visibleCount);

		expect(agent.tokenizer.countsAlike(replaying)).toBe(false);
		agent.setModel(replaying);
		expect(agent.tokenizer.countMessage(turn, floored)).toBeGreaterThan(visibleCount + 1000);
		expect(agent.tokenizer.countMessage(turn)).toBeGreaterThan(agent.tokenizer.countMessage(turn, floored));
		agent.setModel(model);
		expect(agent.tokenizer.countMessage(turn, floored)).toBe(visibleCount);
	});
});

// A chat-completions request without a reasoning slot drops the model's own past thinking, so the
// estimate must not count it; thinking the request carries still counts (#15797).
describe("chat-completions history estimate", () => {
	const THINKING = "Let me reason about the call sites carefully. ".repeat(400);

	function completionsModel(
		compat: Partial<OpenAICompat> & { replayReasoningContent: boolean },
		reasoning = true,
		id = "Qwen3.8-27B",
	): Model<"openai-completions"> {
		return buildModel({
			id,
			name: id,
			api: "openai-completions",
			provider: "my-host",
			baseUrl: "http://my-server.example:8000/v1",
			reasoning,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 262_144,
			maxTokens: 32_768,
			compat: { thinkingFormat: "qwen-chat-template", ...compat },
		});
	}
	const thinkingTurn = (from: Model, thinkingSignature: string) =>
		turnFrom(from, [{ type: "thinking", thinking: THINKING, thinkingSignature }, toolCall], {
			output: 3_000,
			stopReason: "toolUse",
		});

	const dropping = completionsModel({ replayReasoningContent: false });
	const replaying = completionsModel({ replayReasoningContent: true });
	const copilotGemini = buildModel({
		...dropping,
		id: "gemini-4-neon",
		provider: "github-copilot",
		baseUrl: "https://api.githubcopilot.com",
		compat: { replayReasoningContent: false },
	});
	const toolCallOnly = new Tokenizer(dropping).countMessage({ ...thinkingTurn(dropping, "x"), content: [toolCall] });
	const off = { replayReasoningContent: false } as const;

	test.each([
		{ name: "replay off", model: dropping, carried: false },
		{ name: "replay on", model: replaying, carried: true },
		{
			name: "replay only in the thinking view",
			model: completionsModel({ ...off, whenThinking: { replayReasoningContent: true } }),
			carried: true,
		},
		{
			name: "Mistral content parts",
			model: completionsModel({ ...off, mistralReasoningContentParts: true }),
			carried: true,
		},
		{ name: "thinking as text", model: completionsModel({ ...off, requiresThinkingAsText: true }), carried: true },
		{
			name: "reasoning content required for tool calls",
			model: completionsModel({ ...off, requiresReasoningContentForToolCalls: true }),
			carried: true,
		},
		{ name: "Z.AI on a reasoning model", model: completionsModel({ ...off, thinkingFormat: "zai" }), carried: true },
		{
			name: "Z.AI on a non-reasoning model",
			model: completionsModel({ ...off, thinkingFormat: "zai" }, false),
			carried: false,
		},
		// Another model's thinking reaches the request demoted to text.
		{
			name: "another model's turn",
			model: dropping,
			from: completionsModel(off, true, "other-model"),
			carried: true,
		},
		// LiteLLM replays a raw signature's thinking in `thinking_blocks`.
		{ name: "a raw LiteLLM signature", model: dropping, signature: "EqQBCkgIARABGAIiQL", carried: true },
		// Signed `reasoning_details` text replays intact with the encrypted entries.
		{
			name: "signed reasoning_details text",
			model: dropping,
			signature: JSON.stringify({
				reasoningDetails: [{ type: "reasoning.text", text: THINKING, signature: "text-signature" }],
			}),
			carried: true,
		},
	])("counts thinking only when a request carries it: $name", ({ model, from, signature, carried }) => {
		const turn = thinkingTurn(from ?? model, signature ?? "reasoning_content");
		const views = [model.compat, model.compat.whenThinking].filter(view => view !== undefined);
		const messages = transformMessages([turn], model);
		const sent = views.some(view =>
			JSON.stringify(convertMessages(model, { messages }, view)).includes(THINKING.trim()),
		);
		expect(sent).toBe(carried);

		const tokenizer = new Tokenizer(model);
		if (carried) {
			expect(tokenizer.countMessage(turn, floored)).toBeGreaterThan(toolCallOnly + 1000);
		} else {
			expect(tokenizer.countMessage(turn)).toBe(toolCallOnly);
			expect(tokenizer.countMessage(turn, floored)).toBe(toolCallOnly);
		}
	});

	test("counts all replayed Copilot summary text but not its opaque state", () => {
		const first = "Start with the README. ".repeat(120);
		const second = "Then check the manifest. ".repeat(120);
		const opaque = "opaque-state".repeat(300);
		const turn: AssistantMessage = {
			...thinkingTurn(copilotGemini, "reasoning_text"),
			content: [
				{
					type: "thinking",
					thinking: first,
					thinkingSignature: JSON.stringify({ field: "reasoning_text", reasoningOpaque: opaque }),
				},
				{ type: "thinking", thinking: second, thinkingSignature: "reasoning_text" },
				toolCall,
			],
		};
		const messages = convertMessages(copilotGemini, { messages: [turn] }, copilotGemini.compat);
		expect(messages[0]).toMatchObject({
			role: "assistant",
			reasoning_text: first + second,
			reasoning_opaque: opaque,
		});

		const tokenizer = new Tokenizer(copilotGemini);
		const expected = tokenizer.countMessage({ ...turn, content: [toolCall] }) + tokenizer.countTokens(first + second);
		expect(tokenizer.countMessage(turn)).toBe(expected);
		expect(tokenizer.countMessage(turn, floored)).toBe(expected);

		const disabled = { ...copilotGemini, compat: { ...copilotGemini.compat, reasoningOpaqueReplay: false } };
		expect(tokenizer.countsAlike(disabled)).toBe(false);
		const withoutReplay = new Tokenizer(disabled);
		expect(withoutReplay.countMessage(turn)).toBe(withoutReplay.countMessage({ ...turn, content: [toolCall] }));
	});

	test("counts a foreign Copilot turn like its unsigned equivalent", () => {
		const foreign = { ...copilotGemini, id: "other-copilot-model" };
		const signature = JSON.stringify({ field: "reasoning_text", reasoningOpaque: "opaque-state".repeat(300) });
		const turn = thinkingTurn(foreign, signature);
		const [assistant] = convertMessages(copilotGemini, { messages: [turn] }, copilotGemini.compat);
		expect(assistant?.role).toBe("assistant");
		expect(assistant).not.toHaveProperty("reasoning_opaque");

		const tokenizer = new Tokenizer(copilotGemini);
		const unsigned = { ...turn, content: [{ type: "thinking", thinking: THINKING } as const, toolCall] };
		expect(tokenizer.countMessage(turn)).toBe(tokenizer.countMessage(unsigned));
	});

	test.each([{ base: true }, { base: false }])(
		"reserves opaque replay enabled in only one view (base: $base)",
		({ base }) => {
			const model = buildModel({
				...copilotGemini,
				compat: {
					replayReasoningContent: false,
					reasoningOpaqueReplay: base,
					whenThinking: { reasoningOpaqueReplay: !base },
				},
			});
			const turn = thinkingTurn(model, '{"reasoningOpaque":"prior-state","field":"reasoning_text"}');
			const tokenizer = new Tokenizer(model);
			const withoutSummary = tokenizer.countMessage({ ...turn, content: [toolCall] });
			expect(tokenizer.countMessage(turn)).toBe(withoutSummary + tokenizer.countTokens(THINKING));
			expect(tokenizer.countMessage(turn, floored)).toBe(withoutSummary);
			const alwaysReplays = {
				...model,
				compat: { ...model.compat, reasoningOpaqueReplay: true, whenThinking: undefined },
			};
			expect(tokenizer.countsAlike(alwaysReplays)).toBe(false);
		},
	);

	test.each([
		{ stopReason: "length", replays: false },
		{ stopReason: "stop", replays: true },
	] as const)("counts Copilot thinking-only turns as replayed after $stopReason", ({ stopReason, replays }) => {
		const opaque = "opaque-state".repeat(300);
		const signature = JSON.stringify({ field: "reasoning_text", reasoningOpaque: opaque });
		const turn: AssistantMessage = {
			...thinkingTurn(copilotGemini, signature),
			content: [{ type: "thinking", thinking: THINKING, thinkingSignature: signature }],
			stopReason,
		};
		const messages = convertMessages(copilotGemini, { messages: [turn] }, copilotGemini.compat);
		if (replays) {
			expect(messages).toHaveLength(1);
			expect(messages[0]).toMatchObject({
				role: "assistant",
				reasoning_text: THINKING,
				reasoning_opaque: opaque,
			});
		} else {
			expect(messages).toEqual([]);
		}
		const tokenizer = new Tokenizer(copilotGemini);
		const expected = replays ? tokenizer.countTokens(THINKING) : 0;
		expect(tokenizer.countMessage(turn)).toBe(expected);
		expect(tokenizer.countMessage(turn, floored)).toBe(expected);
	});

	test("does not charge tokens for a Copilot turn carrying opaque state alone", () => {
		const opaque = "opaque-state".repeat(300);
		const turn = turnFrom(
			copilotGemini,
			[{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify({ reasoningOpaque: opaque }) }],
			{ stopReason: "stop" },
		);
		const [assistant] = convertMessages(copilotGemini, { messages: [turn] }, copilotGemini.compat);
		expect(assistant).toMatchObject({ role: "assistant", reasoning_opaque: opaque });
		expect(assistant).not.toHaveProperty("reasoning_text");

		const tokenizer = new Tokenizer(copilotGemini);
		expect(tokenizer.countMessage(turn)).toBe(0);
		expect(tokenizer.countMessage(turn, floored)).toBe(0);
	});

	test.each(["error", "aborted"] as const)("does not budget an opaque summary after %s", stopReason => {
		const signature = JSON.stringify({ field: "reasoning_text", reasoningOpaque: "opaque-state".repeat(300) });
		const turn: AssistantMessage = {
			...thinkingTurn(copilotGemini, signature),
			content: [
				{ type: "thinking", thinking: THINKING, thinkingSignature: signature },
				{ type: "text", text: "Partial answer" },
			],
			stopReason,
		};
		const tokenizer = new Tokenizer(copilotGemini);
		const textOnly = tokenizer.countMessage({ ...turn, content: [{ type: "text", text: "Partial answer" }] });
		expect(tokenizer.countMessage(turn)).toBe(textOnly);
		expect(tokenizer.countMessage(turn, floored)).toBe(textOnly);
	});

	test("preserves signed reasoning_details pricing alongside a replayed opaque summary", () => {
		const signedDetails = [{ type: "reasoning.text", text: THINKING, signature: "sig".repeat(400) }];
		const summaryOnly = thinkingTurn(
			copilotGemini,
			JSON.stringify({ field: "reasoning_text", reasoningOpaque: "opaque-small" }),
		);
		const mixedSmallOpaque = thinkingTurn(
			copilotGemini,
			JSON.stringify({ field: "reasoning_text", reasoningOpaque: "opaque-small", reasoningDetails: signedDetails }),
		);
		const mixedLargeOpaque = thinkingTurn(
			copilotGemini,
			JSON.stringify({
				field: "reasoning_text",
				reasoningOpaque: "opaque-large".repeat(300),
				reasoningDetails: signedDetails,
			}),
		);
		const tokenizer = new Tokenizer(copilotGemini);
		expect(tokenizer.countMessage(mixedSmallOpaque)).toBeGreaterThan(tokenizer.countMessage(summaryOnly));
		expect(tokenizer.countMessage(mixedLargeOpaque)).toBe(tokenizer.countMessage(mixedSmallOpaque));
		expect(tokenizer.countMessage(mixedLargeOpaque, floored)).toBe(tokenizer.countMessage(summaryOnly, floored));
	});

	test("recounts after the replay policy changes", () => {
		const turn = thinkingTurn(dropping, "reasoning_content");
		const agent = new Agent({ initialState: { model: dropping, systemPrompt: [], tools: [], messages: [] } });
		expect(agent.tokenizer.countMessage(turn, floored)).toBe(toolCallOnly);
		expect(agent.tokenizer.countsAlike(replaying)).toBe(false);
		agent.setModel(replaying);
		expect(agent.tokenizer.countMessage(turn, floored)).toBeGreaterThan(toolCallOnly + 1000);
	});
});

// A replayed signed thinking block costs what the reading model bills: Claude rebuilds the full
// reasoning from the signature and bills the turn's output size; other readers pay the signature bytes.
describe("countMessage replayed thinking", () => {
	const SIGNATURE = "s".repeat(4000);
	const VISIBLE = "Check the call sites first.";
	// What the visible blocks count to in the test env (bytes/4 per fragment).
	const VISIBLE_TOKENS = 9;
	const OUTPUT_TOKENS = 3000;

	const signedTurn = (
		from: Pick<Model, "api" | "provider" | "id">,
		thinking: string,
		stopReason: AssistantMessage["stopReason"] = "toolUse",
		extra: AssistantMessage["content"] = [],
	) =>
		turnFrom(
			from,
			[{ type: "thinking", thinking, thinkingSignature: SIGNATURE }, { type: "text", text: "Done." }, ...extra],
			{ output: OUTPUT_TOKENS, stopReason },
		);
	/** Asserts `turn` counts only its visible blocks: the replay strips its signatures. */
	const expectStripped = (tokenizer: Tokenizer, turn: AssistantMessage) =>
		expect(tokenizer.countMessage(turn)).toBe(tokenizer.countMessage(turn, floored));

	const opus = bundled("anthropic", "claude-opus-5-5");
	const bedrockOpus = bundled("amazon-bedrock", "global.anthropic.claude-opus-5-5");

	test.each([
		["on the Claude API", opus, opus, VISIBLE, "toolUse"],
		["on Bedrock", bedrockOpus, bedrockOpus, VISIBLE, "toolUse"],
		// Omitted display: no visible thinking, the same reasoning billed.
		["with its thinking omitted", opus, opus, "", "toolUse"],
		// The Claude API keeps another model's signature from the same deployment.
		[
			"from another Claude model on the same deployment",
			opus,
			bundled("anthropic", "claude-opus-5"),
			VISIBLE,
			"toolUse",
		],
		// The thinking finished, signed, before max_tokens or an abort cut the text short.
		["that stopped on length", opus, opus, VISIBLE, "length"],
		["aborted after its thinking", opus, opus, VISIBLE, "aborted"],
	] as const)("charges a Claude turn replayed natively %s its output size", (_case, model, from, thinking, stop) => {
		const tokenizer = new Tokenizer(model);
		expect(tokenizer.countMessage(signedTurn(from, thinking, stop))).toBe(OUTPUT_TOKENS);
		// The compaction floor stays at the visible blocks.
		if (thinking) expect(tokenizer.countMessage(signedTurn(from, thinking, stop), floored)).toBe(VISIBLE_TOKENS);
	});

	test.each([
		// A signature is bound to the deployment that minted it.
		["a turn from another host", bedrockOpus, opus],
		// Bedrock binds it to the model too: another model's turn replays as text.
		[
			"another Claude model's turn on Bedrock",
			bedrockOpus,
			bundled("amazon-bedrock", "global.anthropic.claude-opus-5"),
		],
	] as const)("charges only the visible blocks for %s, never the signature", (_case, model, from) => {
		expect(new Tokenizer(model).countMessage(signedTurn(from, VISIBLE))).toBe(VISIBLE_TOKENS);
	});

	test("counts a model registered again on another deployment as a fresh registration of it does", () => {
		// If this regresses, a model registered again with its deployment changed (compat.officialEndpoint) keeps the
		// tokenizer built for the old deployment, which replays another Claude model's signed turn as the old one did.
		const from = bundled("anthropic", "claude-opus-5");
		const official = {
			...opus,
			compat: { ...opus.compat, officialEndpoint: true },
			thinking: { ...opus.thinking, prefixBinding: false },
		} as unknown as typeof opus;
		const other = { ...official, compat: { ...official.compat, officialEndpoint: false } } as unknown as typeof opus;
		const fresh = (model: typeof opus) => new Tokenizer(model).countMessage(signedTurn(from, VISIBLE));
		// The deployment decides the count, so the case can fail.
		expect(fresh(other)).not.toBe(fresh(official));
		expect(new Tokenizer(official).countsAlike(other)).toBe(false);
		expect(new Tokenizer(other).countsAlike(official)).toBe(false);
		expect(new Tokenizer(official).countsAlike({ ...official })).toBe(true);
		// Prefix-bound thinking keeps the signature as the official endpoint does.
		const bound = { ...other, thinking: { ...other.thinking, prefixBinding: true } } as unknown as typeof opus;
		expect(fresh(bound)).toBe(fresh(official));
		expect(new Tokenizer(other).countsAlike(bound)).toBe(false);
		const agent = new Agent({ initialState: { model: official, systemPrompt: [], tools: [], messages: [] } });
		agent.setModel(other);
		expect(agent.tokenizer.countMessage(signedTurn(from, VISIBLE))).toBe(fresh(other));
	});

	test("counts a filtered reader registered again under another id as a fresh registration of it does", () => {
		// If this regresses, a filtered reader registered again under another id keeps the tokenizer built for the old
		// id, which takes the old model's turns for its own.
		const muse = bundled("openrouter", "meta/muse-spark-1.3");
		const renamed = { ...muse, id: "meta/muse-spark-1.3-next" } as typeof muse;
		const fresh = (model: typeof muse) => new Tokenizer(model).countMessage(signedTurn(muse, VISIBLE));
		// The id decides whether the turn is the reader's own, so the case can fail.
		expect(fresh(renamed)).not.toBe(fresh(muse));
		expect(new Tokenizer(muse).countsAlike(renamed)).toBe(false);
		expect(new Tokenizer(muse).countsAlike({ ...muse })).toBe(true);
		const agent = new Agent({ initialState: { model: muse, systemPrompt: [], tools: [], messages: [] } });
		agent.setModel(renamed);
		expect(agent.tokenizer.countMessage(signedTurn(muse, VISIBLE))).toBe(fresh(renamed));
	});

	test("counts two models apart whose names a joined identity key would run together", () => {
		// If this regresses, a model registered again under a provider or id that holds the key's separator keeps the
		// tokenizer of the model whose joined name it matches. A provider and an id are free text, so no separator
		// tells them apart and the key is written as JSON.
		const muse = bundled("openrouter", "meta/muse-spark-1.3");
		const first = { ...muse, provider: "local-muse", id: "openrouter\0alias" } as typeof muse;
		const second = { ...muse, provider: "local-muse\0openrouter", id: "alias" } as typeof muse;
		// Joined by a separator the two names make one key, so the case can fail.
		const joined = (model: typeof muse) => `${model.api}\0${model.provider}\0${model.id}`;
		expect(joined(second)).toBe(joined(first));
		const fresh = (model: typeof muse) => new Tokenizer(model).countMessage(signedTurn(first, VISIBLE));
		// The turn is the first model's own thinking, which its request never sends, and foreign to the second.
		expect(fresh(second)).not.toBe(fresh(first));
		expect(new Tokenizer(first).countsAlike(second)).toBe(false);
		expect(new Tokenizer(second).countsAlike(first)).toBe(false);
		const agent = new Agent({ initialState: { model: first, systemPrompt: [], tools: [], messages: [] } });
		agent.setModel(second);
		expect(agent.tokenizer.countMessage(signedTurn(first, VISIBLE))).toBe(fresh(second));
	});

	test("charges nothing for a filtered reader's own thinking, which its request never sends", () => {
		// OpenRouter's Muse Spark route strips reasoning items and its encoder drops same-model thinking.
		const muse = bundled("openrouter", "meta/muse-spark-1.3");
		expect(new Tokenizer(muse).countMessage(signedTurn(muse, VISIBLE))).toBe(2);
	});

	test("charges only the visible thinking of an aborted turn's final, partly signed block", () => {
		// The replay drops that block's signature, so no reasoning rides along.
		expectStripped(new Tokenizer(opus), {
			...signedTurn(opus, VISIBLE, "aborted"),
			content: [{ type: "thinking", thinking: VISIBLE, thinkingSignature: SIGNATURE }],
		});
	});

	test("strips a turn that abandoned its tool calls, except as the latest turn on the Claude API", () => {
		// The replay strips every signature of a turn whose tool calls ended without a tool-use stop;
		// the Anthropic Messages replay keeps the latest turn byte-for-byte, Bedrock's Converse does not.
		for (const stop of ["stop", "length"] as const) {
			const tokenizer = new Tokenizer(opus);
			const turn = signedTurn(opus, VISIBLE, stop, [toolCall]);
			expect(tokenizer.countLatestTurn(turn)).toBe(OUTPUT_TOKENS);
			// An older position, counted after it, still gets the stripped count.
			expectStripped(tokenizer, turn);

			const bedrock = new Tokenizer(bedrockOpus);
			const bedrockTurn = signedTurn(bedrockOpus, VISIBLE, stop, [toolCall]);
			expect(bedrock.countLatestTurn(bedrockTurn)).toBe(bedrock.countMessage(bedrockTurn));
		}
		expect(new Tokenizer(opus).countMessage(signedTurn(opus, VISIBLE, "toolUse", [toolCall]))).toBe(OUTPUT_TOKENS);
	});

	test("lowers a native Claude replay by the visible text a shake rewrite removes, after a reload too", () => {
		// The output was mostly a 2,000-token code block; shake replaces it, the reasoning still replays.
		const turn = signedTurn(opus, VISIBLE);
		turn.content = [turn.content[0], { type: "text", text: `\`\`\`\n${"x".repeat(7_992)}\n\`\`\`` }];
		const tokenizer = new Tokenizer(opus);
		expect(tokenizer.countMessage(turn)).toBe(OUTPUT_TOKENS);
		const entry: SessionMessageEntry = { type: "message", id: "a", parentId: null, timestamp: "", message: turn };
		applyShakeRegions(
			collectShakeRegions([entry], tokenizer, RESCUE_SHAKE_CONFIG).map(region => ({
				region,
				replacement: "[shaken]",
				replacementTokens: tokenizer.countTokens("[shaken]"),
			})),
		);
		// 3,000 output − (7 thinking + 2,000 block) visible = 993 reasoning, plus 7 + 2 visible now.
		expect(tokenizer.countMessage(turn)).toBe(993 + 7 + 2);
		// A reopened session, or a model switch, counts the saved turn in a new tokenizer.
		expect(new Tokenizer(opus).countMessage(JSON.parse(JSON.stringify(turn)))).toBe(993 + 7 + 2);
	});

	// The signature is charged exactly when the request encoder keeps it: what `transformMessages`
	// leaves on the turn.
	function keptSignature(model: Model, turn: AssistantMessage): boolean {
		return transformMessages([turn], model).some(
			message =>
				message.role === "assistant" &&
				message.content.some(block => block.type === "thinking" && block.thinkingSignature === SIGNATURE),
		);
	}
	const gemini = bundled("google", "gemini-3-pro-preview");
	const glm = bundled("zai", "glm-5.3");
	test.each([
		["Gemini's own turn to a reader whose catalog prices it", gemini, gemini, true],
		["a Claude turn to Gemini", gemini, opus, false],
		["another Gemini model's turn to Gemini", gemini, bundled("google", "gemini-3-flash-preview"), false],
		["another GLM's turn to a compatible Anthropic endpoint", glm, bundled("zai", "glm-5.2"), true],
		["a MiniMax turn to a compatible Anthropic endpoint", glm, bundled("minimax", "MiniMax-M3"), true],
	] as const)("charges the signature of %s only when the request keeps it", (_case, model, from, kept) => {
		const turn = signedTurn(from, VISIBLE);
		expect(keptSignature(model, turn)).toBe(kept);
		expect(new Tokenizer(model).countMessage(turn)).toBe(VISIBLE_TOKENS + (kept ? 1000 : 0));
		expect(new Tokenizer(model).countMessage(turn, floored)).toBe(VISIBLE_TOKENS);
	});
});

// A turn's native Responses history replays its reasoning items only to the api, model and provider
// that produced it, and Codex bills each replayed turn at its reported reasoning tokens. The
// ciphertext (~3x larger) is not that price; reasoning that is not replayed costs nothing.
describe("replayed Responses reasoning", () => {
	const sol = bundled<"openai-codex-responses">("openai-codex", "gpt-6.1-sol");
	const otherCodex = bundled<"openai-codex-responses">("openai-codex", "gpt-6-sol");
	const openai = bundled<"openai-responses">("openai", "gpt-6.1-sol");
	const filteringOpenai = { ...openai, compat: { ...openai.compat, filterReasoningHistory: true } };
	const REASONING_TOKENS = 5_000;
	const THINKING = "Read the guard, patch the branch, then rerun the suite. ".repeat(40).trim();
	const reasoningItem = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "e".repeat(16_000) };
	const callItem = { type: "function_call", call_id: "call_1", name: "read", arguments: '{"path":"a.ts"}' };
	const answerItem = (text: string) => ({
		type: "message",
		role: "assistant",
		content: [{ type: "output_text", text, annotations: [] }],
	});
	// Replayable native output a thinking-only turn can still carry.
	const searchItem = {
		type: "web_search_call",
		id: "ws_1",
		status: "completed",
		action: { type: "search", query: "q" },
	};
	const signedThinking = { type: "thinking", thinking: "", thinkingSignature: JSON.stringify(reasoningItem) } as const;
	const unsigned = { type: "thinking", thinking: "" } as const;

	const responsesTurn = (
		model: Model,
		providerPayload: AssistantMessage["providerPayload"],
		content: AssistantMessage["content"] = [signedThinking, toolCall],
		stopReason: AssistantMessage["stopReason"] = "toolUse",
	) => turnFrom(model, content, { providerPayload, stopReason, output: 6_000, reasoningTokens: REASONING_TOKENS });
	const history = (
		provider: string,
		items: Array<Record<string, unknown>> = [reasoningItem, callItem],
	): AssistantMessage["providerPayload"] => ({ type: "openaiResponsesHistory", provider, dt: true, items });
	const codexTurn = (payload: AssistantMessage["providerPayload"], signed = true) =>
		responsesTurn(sol, payload, [signed ? signedThinking : unsigned, toolCall]);
	const replayed = (provider: string = sol.provider) => codexTurn(history(provider));
	/** What `tokenizer` charges `model`'s turn without any reasoning. */
	const visibleTokens = (tokenizer: Tokenizer, model: Model = sol) =>
		tokenizer.countMessage(responsesTurn(model, undefined, [unsigned, toolCall]));
	/** Reasoning items the real Codex request carries for `turn`. */
	const wireReasoning = (turn: AssistantMessage) =>
		convertCodexResponsesMessages(sol, { messages: [turn] }).filter(item => item.type === "reasoning").length;

	test("charges the turn's reported reasoning tokens, not its ciphertext, only to the model it replays to", () => {
		const tokenizer = new Tokenizer(sol);
		const expected = visibleTokens(tokenizer) + REASONING_TOKENS;
		expect(tokenizer.countMessage(replayed())).toBe(expected);
		// The provider's own count is a token price, so the stored-context floor keeps it too.
		expect(tokenizer.countMessage(replayed(), floored)).toBe(expected);
		// Minted for another provider, or carrying no reasoning item: nothing replays.
		expect(tokenizer.countMessage(replayed("openai"), floored)).toBe(visibleTokens(tokenizer));
		expect(tokenizer.countMessage(codexTurn(history(sol.provider, [callItem])), floored)).toBe(
			visibleTokens(tokenizer),
		);
		// Another model on the same provider gets the turn re-encoded without its reasoning.
		const other = new Tokenizer(otherCodex);
		expect(other.countMessage(replayed(), floored)).toBe(visibleTokens(other));
	});

	test("does not count plaintext thinking on top of replayed Responses history", async () => {
		const thinking = { type: "thinking", thinking: THINKING } as const;
		const turn = responsesTurn(openai, history(openai.provider), [thinking, toolCall]);
		const tokenizer = new Tokenizer(openai);
		const warmInput = await responsesWireInput(openai, turn);
		expect(warmInput.filter(item => isRecord(item) && item.type === "reasoning")).toHaveLength(1);
		expect(assistantWireText(warmInput)).toEqual(["read", '{"path":"a.ts"}']);
		const expected = visibleTokens(tokenizer, openai) + REASONING_TOKENS;
		expect(tokenizer.countMessage(turn)).toBe(expected);
		expect(tokenizer.countMessage(turn, floored)).toBe(expected);
		expect(tokenizer.countTokens(THINKING)).toBeGreaterThan(0);

		const answerOnly = responsesTurn(
			openai,
			history(openai.provider, [answerItem("answer")]),
			[thinking, { type: "text", text: "answer" }],
			"stop",
		);
		const answerWire = assistantWireText(await responsesWireInput(openai, answerOnly));
		expect(answerWire).toEqual(["answer"]);
		expect(tokenizer.countMessage(answerOnly)).toBe(tokenizer.countTokens(answerWire));
		expect(tokenizer.countMessage(answerOnly, floored)).toBe(tokenizer.countTokens(answerWire));

		const truncated = responsesTurn(
			openai,
			history(openai.provider, [reasoningItem, searchItem]),
			[thinking],
			"aborted",
		);
		expect(assistantWireText(await responsesWireInput(openai, truncated))).toEqual([]);
		expect(tokenizer.countMessage(truncated)).toBe(0);
		expect(tokenizer.countMessage(truncated, floored)).toBe(0);

		const reasoningOnly = responsesTurn(openai, history(openai.provider, [reasoningItem]), [thinking], "stop");
		expect(assistantWireText(await responsesWireInput(openai, reasoningOnly))).toEqual([]);
		expect(tokenizer.countMessage(reasoningOnly)).toBe(0);
		expect(tokenizer.countMessage(reasoningOnly, floored)).toBe(0);

		const coldWire = async (model: Model<"openai-responses">, message: AssistantMessage) => {
			const state = new Map<string, ProviderSessionState>();
			try {
				await responsesWireInput(model, message, state, { reasoning: "high" });
				for (const entry of state.values()) entry.close();
				return await responsesWireInput(model, message, state, { reasoning: "high" });
			} finally {
				for (const entry of state.values()) entry.close();
			}
		};

		const cold = new Tokenizer(openai, { nativeHistoryReplay: false });
		const coldOpenaiInput = await coldWire(openai, turn);
		expect(coldOpenaiInput.filter(item => isRecord(item) && item.type === "reasoning")).toHaveLength(0);
		expect(assistantWireText(coldOpenaiInput)).toEqual(["read", '{"path":"a.ts"}']);
		expect(cold.countMessage(turn)).toBe(visibleTokens(cold, openai));
		expect(cold.countMessage(turn, floored)).toBe(visibleTokens(cold, openai));

		// Cold rebuild on a reasoning-required Responses target synthesizes a reasoning_text item from thinking.
		const deepseekGo = bundled<"openai-responses">("opencode-go", "deepseek-v4-flash");
		const deepseekTurn = responsesTurn(deepseekGo, history(deepseekGo.provider), [
			{ type: "thinking", thinking: THINKING, thinkingSignature: JSON.stringify(reasoningItem) },
			toolCall,
		]);
		const coldDeepseek = new Tokenizer(deepseekGo, { nativeHistoryReplay: false });
		const coldDeepseekInput = await coldWire(deepseekGo, deepseekTurn);
		expect(coldDeepseekInput.filter(item => isRecord(item) && item.type === "reasoning")).toHaveLength(1);
		expect(assistantWireText(coldDeepseekInput)).toEqual([THINKING, "read", '{"path":"a.ts"}']);
		expect(coldDeepseek.countMessage(deepseekTurn)).toBe(
			visibleTokens(coldDeepseek, deepseekGo) + coldDeepseek.countTokens(THINKING),
		);
		expect(coldDeepseek.countMessage(deepseekTurn, floored)).toBe(
			visibleTokens(coldDeepseek, deepseekGo) + coldDeepseek.countTokens(THINKING),
		);

		const warmDeepseek = new Tokenizer(deepseekGo);
		expect(warmDeepseek.countMessage(deepseekTurn)).toBe(visibleTokens(warmDeepseek, deepseekGo) + REASONING_TOKENS);
	});

	test("charges nothing to a reader that filters reasoning history, and never shares its tokenizer", () => {
		const turn = responsesTurn(openai, history(openai.provider));
		const replaying = new Tokenizer(openai);
		expect(replaying.countMessage(turn, floored)).toBe(visibleTokens(replaying, openai) + REASONING_TOKENS);
		const filtering = new Tokenizer(filteringOpenai);
		expect(filtering.countMessage(turn, floored)).toBe(visibleTokens(filtering, openai));
		// Filtering changes what a turn counts to, so it keys reuse even without a replay identity.
		const filtered = new Tokenizer({ tokenizer: filteringOpenai.tokenizer, compat: filteringOpenai.compat });
		expect(filtered.countsAlike({ tokenizer: filteringOpenai.tokenizer })).toBe(false);
		expect(filtered.countsAlike({ tokenizer: filteringOpenai.tokenizer, compat: filteringOpenai.compat })).toBe(true);
	});

	test("prices only the bytes a filtered Responses request carries for a turn's thinking", async () => {
		const thinking = {
			type: "thinking",
			thinking: THINKING,
			thinkingSignature: JSON.stringify(reasoningItem),
		} as const;
		const answer = { type: "text", text: "answer" } as const;
		// Filtering strips the reasoning item from the native payload and nothing else.
		const ownTurn = responsesTurn(
			filteringOpenai,
			history(filteringOpenai.provider, [reasoningItem, answerItem("answer")]),
			[thinking, answer],
			"stop",
		);
		const tokenizer = new Tokenizer(filteringOpenai);
		const sent = assistantWireText(await responsesWireInput(filteringOpenai, ownTurn));
		expect(sent).toEqual(["answer"]);
		expect(tokenizer.countMessage(ownTurn)).toBe(tokenizer.countTokens(sent));
		expect(tokenizer.countMessage(ownTurn, floored)).toBe(tokenizer.countTokens(sent));

		// Another model's thinking is demoted to visible text the request carries, priced as rendered.
		const demoted = renderDemotedThinking(filteringOpenai.id, THINKING);
		const foreignTurn = { ...ownTurn, model: "another-model" };
		expect(assistantWireText(await responsesWireInput(filteringOpenai, foreignTurn))).toEqual([demoted, "answer"]);
		expect(tokenizer.countMessage(foreignTurn)).toBe(tokenizer.countTokens([demoted, "answer"]));

		// Control: the replaying route prices reasoning from usage, not from the thinking text.
		const replaying = new Tokenizer(openai);
		const replayedTurn = (content: AssistantMessage["content"]) =>
			responsesTurn(openai, history(openai.provider), content, "stop");
		expect(replaying.countMessage(replayedTurn([thinking, answer]))).toBe(
			replaying.countTokens("answer") + REASONING_TOKENS,
		);
		expect(
			replaying.countMessage(replayedTurn([thinking, answer])) - replaying.countMessage(replayedTurn([answer])),
		).toBe(0);
	});

	test.each([
		["z-ai/glm-5.2", true],
		["moonshotai/kimi-k2.5", false],
		["anthropic/claude-sonnet-4.5", false],
	] as const)(
		"prices filtered tool-call thinking for %s according to its reconstruction policy",
		async (id, rebuilds) => {
			// Force filtering on each route: GLM requires synthetic reasoning for tool calls,
			// while Claude must not receive synthetic reasoning.
			const model = bundled<"openrouter">("openrouter", id);
			const openRouter = { ...model, compat: { ...model.compat, filterReasoningHistory: true } };
			const tokenizer = new Tokenizer(openRouter);
			const cases: Array<[AssistantMessage["content"][number], AssistantMessage["stopReason"], string[]]> = [
				// When required, the whole thinking text rides as `reasoning_text`, never a placeholder.
				[toolCall, "toolUse", [...(rebuilds ? [THINKING] : []), "read", '{"path":"a.ts"}']],
				// Without a tool call nothing is rebuilt and the thinking text is dropped.
				[{ type: "text", text: "answer" }, "stop", ["answer"]],
			];
			for (const [last, stopReason, expected] of cases) {
				const turn = responsesTurn(
					openRouter,
					undefined,
					[{ type: "thinking", thinking: THINKING }, last],
					stopReason,
				);
				const sent = assistantWireText(
					await responsesWireInput(openRouter, turn, undefined, { reasoning: "high" }),
				);
				expect(sent).toEqual(expected);
				expect(tokenizer.countMessage(turn)).toBe(tokenizer.countTokens(sent));
				expect(tokenizer.countMessage(turn, floored)).toBe(tokenizer.countTokens(sent));
			}
		},
	);

	test("charges nothing, signature included, for a turn whose replay sends no reasoning", () => {
		const tokenizer = new Tokenizer(sol);
		const dropped: Array<[string, AssistantMessage]> = [
			// The sanitizer turns these native payloads into nothing replayable.
			[
				"hidden-empty",
				responsesTurn(
					sol,
					history(sol.provider, [reasoningItem, answerItem("")]),
					[signedThinking, { type: "text", text: "" }],
					"stop",
				),
			],
			["reasoning-only", responsesTurn(sol, history(sol.provider, [reasoningItem]), [signedThinking], "stop")],
			// transformMessages drops cut-off thinking-only turns even when their items would replay.
			...(["length", "error", "aborted"] as const).map((stopReason): [string, AssistantMessage] => [
				`thinking-only ${stopReason}`,
				responsesTurn(sol, history(sol.provider, [reasoningItem, searchItem]), [signedThinking], stopReason),
			]),
		];
		for (const [name, turn] of dropped) {
			expect({
				name,
				wire: wireReasoning(turn),
				count: tokenizer.countMessage(turn),
				floor: tokenizer.countMessage(turn, floored),
			}).toEqual({ name, wire: 0, count: 0, floor: 0 });
		}
		// Controls: the same items replay when the turn finished, and reasoning ahead of a tool call
		// replays even when the turn was cut off.
		const finished = responsesTurn(sol, history(sol.provider, [reasoningItem, searchItem]), [signedThinking], "stop");
		expect(wireReasoning(finished)).toBe(1);
		expect(tokenizer.countMessage(finished, floored)).toBe(REASONING_TOKENS);
		const cutOffCall = responsesTurn(sol, history(sol.provider), [signedThinking, toolCall], "length");
		expect(wireReasoning(cutOffCall)).toBe(1);
		expect(tokenizer.countMessage(cutOffCall, floored)).toBe(visibleTokens(tokenizer) + REASONING_TOKENS);
	});

	test("an Agent recounts replayed reasoning after switching to a model it does not replay to", () => {
		const agent = new Agent({ initialState: { model: sol, systemPrompt: [], tools: [], messages: [] } });
		expect(agent.tokenizer.countMessage(replayed(), floored)).toBe(visibleTokens(agent.tokenizer) + REASONING_TOKENS);
		agent.setModel(otherCodex);
		expect(agent.tokenizer.countMessage(replayed(), floored)).toBe(visibleTokens(agent.tokenizer));
	});

	test("prices a replayed turn whose backend reported no reasoning tokens at its signature", () => {
		const unreported = replayed();
		delete unreported.usage.reasoningTokens;
		// The reasoning item still goes on the wire, so the turn is not free: its price is the ciphertext.
		expect(wireReasoning(unreported)).toBe(1);
		const tokenizer = new Tokenizer(sol);
		expect(tokenizer.countMessage(unreported)).toBe(
			visibleTokens(tokenizer) + tokenizer.countTokens(JSON.stringify(reasoningItem)),
		);
		expect(tokenizer.countMessage(unreported, floored)).toBe(visibleTokens(tokenizer));
		// Another model re-encodes the turn without its reasoning: neither price applies.
		const reencoding = new Tokenizer(otherCodex);
		expect(reencoding.countMessage(unreported)).toBe(visibleTokens(reencoding));
		// Plaintext summary text carried alongside the signature is not charged on top of it or on the floor.
		const summaryItem = { ...reasoningItem, summary: [{ type: "summary_text", text: "reasoningOpaque" }] };
		const unreportedWithText = responsesTurn(sol, history(sol.provider, [summaryItem, callItem]), [
			{ type: "thinking", thinking: THINKING, thinkingSignature: JSON.stringify(summaryItem) },
			toolCall,
		]);
		delete unreportedWithText.usage.reasoningTokens;
		expect(tokenizer.countMessage(unreportedWithText)).toBe(
			visibleTokens(tokenizer) + tokenizer.countTokens(JSON.stringify(summaryItem)),
		);
		expect(tokenizer.countMessage(unreportedWithText, floored)).toBe(visibleTokens(tokenizer));
	});

	test("follows a cold Responses session, which rebuilds encrypted reasoning out of the request", async () => {
		const copilot = bundled<"openai-responses">("github-copilot", "gpt-5.2");
		const encrypted = responsesTurn(copilot, history(copilot.provider));
		// Plaintext reasoning bound to no server state replays natively even cold.
		const plaintext = responsesTurn(
			copilot,
			history(copilot.provider, [
				{ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "Reasoning." }] },
				callItem,
			]),
		);
		const providerSessionState = new Map<string, ProviderSessionState>();
		const agent = new Agent({
			initialState: { model: copilot, systemPrompt: [], tools: [], messages: [] },
			providerSessionState,
		});
		const visible = () => visibleTokens(agent.tokenizer, copilot);
		const observe = async () => ({
			wire: await responsesWireReasoning(copilot, encrypted, providerSessionState),
			count: agent.tokenizer.countMessage(encrypted),
			floor: agent.tokenizer.countMessage(encrypted, floored),
		});

		const cold = await observe();
		expect(cold).toEqual({ wire: 0, count: visible(), floor: visible() });
		expect(await responsesWireReasoning(copilot, plaintext, providerSessionState)).toBe(1);
		expect(agent.tokenizer.countMessage(plaintext, floored)).toBe(visible() + REASONING_TOKENS);
		// The first successful response warms the session (as the provider does).
		for (const state of providerSessionState.values()) {
			(state as ProviderSessionState & { nativeHistoryReplayWarmed: boolean }).nativeHistoryReplayWarmed = true;
		}
		const warm = visible() + REASONING_TOKENS;
		expect(await observe()).toEqual({ wire: 1, count: warm, floor: warm });
		for (const state of providerSessionState.values()) state.close();
		expect(await observe()).toEqual(cold);
	});
});

/** The input items the real Responses request carries for `turn` under the session's replay state. */
async function responsesWireInput(
	model: Model<Api>,
	turn: AssistantMessage,
	providerSessionState?: Map<string, ProviderSessionState>,
	options?: { reasoning?: OpenAIResponsesOptions["reasoning"] },
): Promise<unknown[]> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	const messages = [
		{ role: "user" as const, content: "Question?", timestamp: 0 },
		turn,
		{ role: "user" as const, content: "Next.", timestamp: 0 },
	];
	streamOpenAIResponses(
		model as Model<"openai-responses">,
		{ messages },
		{
			apiKey: "test-key",
			signal: AbortSignal.abort(),
			providerSessionState,
			onPayload: resolve,
			reasoning: options?.reasoning,
		},
	);
	const payload = await promise;
	if (!isRecord(payload) || !Array.isArray(payload.input)) throw new Error("expected a Responses payload");
	return payload.input;
}

async function responsesWireReasoning(
	model: Model<"openai-responses">,
	turn: AssistantMessage,
	providerSessionState: Map<string, ProviderSessionState>,
): Promise<number> {
	const input = await responsesWireInput(model, turn, providerSessionState);
	return input.filter(item => isRecord(item) && item.type === "reasoning").length;
}

/**
 * The assistant-side text the request carries for a turn — rebuilt reasoning text, visible text, and
 * tool-call names and arguments — in the tokenizer's pricing order.
 */
function assistantWireText(input: readonly unknown[]): string[] {
	const texts = (parts: unknown, type: string) =>
		Array.isArray(parts)
			? parts.flatMap(part =>
					isRecord(part) && part.type === type && typeof part.text === "string" && part.text ? [part.text] : [],
				)
			: [];
	return input.flatMap(item => {
		if (!isRecord(item)) return [];
		// The encoder rebuilds a filtered turn's dropped item from its thinking text.
		if (item.type === "reasoning") return texts(item.content, "reasoning_text");
		if (item.type === "function_call" && typeof item.name === "string" && typeof item.arguments === "string") {
			return [item.name, item.arguments];
		}
		return item.type === "message" && item.role === "assistant" ? texts(item.content, "output_text") : [];
	});
}
