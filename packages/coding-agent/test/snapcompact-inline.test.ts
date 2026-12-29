import { SentImages } from "@oh-my-pi/pi-coding-agent/session/sent-images";
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	Context,
	ImageContent,
	Message,
	Model,
	TextContent,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import { getProviderHooks, setProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import toolResultNote from "../src/prompts/system/snapcompact-toolresult-note.md" with { type: "text" };
import {
	estimateInlineSavings,
	planInlineSwaps,
	type SnapcompactInlineOptions,
	SnapcompactInlineTransformer,
	type SnapcompactSavingsSink,
} from "@oh-my-pi/pi-coding-agent/session/snapcompact-inline";
import type { ReadToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "./helpers/agent-session-setup";

/**
 * Token-dense deterministic word salad: each word is `w` + ≤5 digits, ~7
 * normalized chars with the joining space.
 */
function denseText(words: number): string {
	return Array.from({ length: words }, (_, i) => `w${(i * 7919) % 100000}`).join(" ");
}

/** Frame capacity of the high-capacity test shape. */
const TEST_SHAPE = "6x12-dim";
const DEFAULT_CAPACITY = snapcompact.geometry(snapcompact.resolveShape(undefined, TEST_SHAPE)).capacity;

/**
 * Sized to span exactly 2 default-shape frames (~1.7x one frame's capacity):
 * the legibility-tuned cells pack fewer chars/frame, so the swap's ~6,600
 * estimated image tokens must clear the 0.9 savings gate against a larger
 * text-token bill. 1.7x sits comfortably above break-even while staying at 2
 * frames (the budget math below depends on 2 frames per LARGE).
 */
const LARGE = denseText(Math.ceil((DEFAULT_CAPACITY * 1.7) / 7));
const SMALL = "12 lines OK";
function withTestShape(options: Omit<SnapcompactInlineOptions, "shape">): SnapcompactInlineOptions {
	return { ...options, shape: TEST_SHAPE };
}

function toolResult(id: string, text: string, toolName = "grep"): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

function userMessage(text: string): Message {
	return { role: "user", content: text, timestamp: 0 };
}

function makeModel(
	overrides: {
		id?: string;
		provider?: string;
		input?: ("text" | "image")[];
		api?: "anthropic-messages" | "google-generative-ai";
		baseUrl?: string;
	} = {},
) {
	return buildModel({
		id: overrides.id ?? "test-model",
		name: "Test Model",
		api: overrides.api ?? "anthropic-messages",
		provider: overrides.provider ?? "anthropic",
		baseUrl: overrides.baseUrl ?? "https://example.invalid",
		reasoning: false,
		input: overrides.input ?? ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	});
}

function makeContext(): Context {
	return {
		systemPrompt: ["You are a coding agent.", "Follow the rules."],
		messages: [
			userMessage("first user prompt"),
			toolResult("call_1", LARGE),
			toolResult("call_2", SMALL),
			toolResult("call_3", LARGE),
		],
	};
}

function imageCount(context: Context): number {
	let count = 0;
	for (const message of context.messages) {
		if (typeof message.content === "string") continue;
		for (const block of message.content) if (block.type === "image") count++;
	}
	return count;
}

afterEach(() => {
	vi.restoreAllMocks();
});

const TOOLS_ONLY = { renderSystemPrompt: "none", renderToolResults: true } as const;
const EVERYTHING = { renderSystemPrompt: "all", renderToolResults: true } as const;

/** A transformer on the test shape; tool results only unless `options` says otherwise. */
function transformer(
	options: Omit<SnapcompactInlineOptions, "shape"> = TOOLS_ONLY,
	onSavings?: SnapcompactSavingsSink,
) {
	return new SnapcompactInlineTransformer(withTestShape(options), onSavings);
}

function estimate(options: SnapcompactInlineOptions, model: Model, context: Context) {
	return estimateInlineSavings({
		options,
		model,
		systemPrompt: context.systemPrompt ?? [],
		messages: context.messages,
	});
}

/** Frame renderer stub: one placeholder PNG per frame the text needs (capped at `maxFrames`), recording each call. */
function fakeFrames() {
	const calls: Array<{ text: string; cellWidth: number }> = [];
	return {
		calls,
		renderer: {
			async framesFor(text: string, shape: snapcompact.Shape, maxFrames?: number): Promise<ImageContent[]> {
				calls.push({ text, cellWidth: shape.cellWidth });
				const count = Math.min(await snapcompact.frames(text, { shape }), maxFrames ?? Number.POSITIVE_INFINITY);
				return Array.from({ length: count }, () => ({ type: "image", data: "ZnJhbWU=", mimeType: "image/png" }));
			},
		},
	};
}

/** Texts handed to the real renderer, in order. */
function spyRendered(): () => string[] {
	const spy = spyOn(snapcompact, "renderMany");
	return () => spy.mock.calls.map(call => call[0]);
}

const screenshot: ImageContent = { type: "image", data: "c2NyZWVuc2hvdA==", mimeType: "image/png" };
const paste = (timestamp: number): Message => ({ role: "user", content: [screenshot, screenshot], timestamp });
const thinkingTurn = (timestamp: number, text = `turn ${timestamp}`): AssistantMessage => ({
	...createAssistantMessage(text),
	content: [
		{ type: "thinking", thinking: "reasoning", thinkingSignature: "sig" },
		{ type: "text", text },
	],
	model: "test-model",
	timestamp,
});
const anthropicModel = makeModel();
/** An Anthropic-style provider whose signed thinking binds to the exact preceding prefix. */
const bindingModel = {
	...anthropicModel,
	thinking: { ...anthropicModel.thinking, prefixBinding: true },
} as Model<"anthropic-messages">;
/** Whether each assistant turn keeps its thinking when replayed to {@link bindingModel}, keyed by timestamp. */
const thinkingKept = (messages: Message[]) =>
	Object.fromEntries(
		transformMessages(messages, bindingModel)
			.filter(message => message.role === "assistant")
			.map(message => [message.timestamp, message.content.some(block => block.type === "thinking")]),
	);

describe("SnapcompactInlineTransformer", () => {
	it("keeps the system prompt and tool output as text when no face covers them", async () => {
		// U+0378 is unassigned: no face covers it, and half the text past the ? fallback's share keeps it all as text.
		const text = `${LARGE}${"\u{378}".repeat(LARGE.length)}`;
		const context = { systemPrompt: [text], messages: [userMessage("go"), toolResult("call_1", text)] };
		const model = makeModel();
		const render = spyOn(snapcompact, "renderMany");
		expect(await transformer(EVERYTHING).transform(context, model)).toBe(context);
		expect((await estimate(withTestShape(EVERYTHING), model, context)).savedTokens).toBe(0);
		expect(render).not.toHaveBeenCalled();
	});

	it("is a no-op, never reporting savings, for text-only models and wires that strip image input", async () => {
		let sinkCalls = 0;
		const sink = () => {
			sinkCalls++;
		};
		// Fireworks declares image input, but the Chat Completions guard replaces every image with a placeholder.
		for (const model of [makeModel({ input: ["text"] }), getBundledModel("fireworks", "deepseek-v4-flash")]) {
			const context = makeContext();
			expect(await transformer(EVERYTHING, sink).transform(context, model)).toBe(context);
			const estimated = await estimate(withTestShape(EVERYTHING), model, context);
			expect(estimated.visionCapable).toBe(false);
			expect(estimated.savedTokens).toBe(0);
			expect(estimated.systemPrompt).toBeUndefined();
			expect(estimated.toolResults).toBeUndefined();
		}
		expect(sinkCalls).toBe(0);
	});

	it("treats Copilot business/enterprise endpoints as vision-capable when the model input includes image", async () => {
		for (const baseUrl of ["https://api.business.githubcopilot.com", "https://copilot-api.ghe.example.com"]) {
			const context = makeContext();
			const model = makeModel({ provider: "github-copilot", baseUrl, input: ["text", "image"] });
			expect((await estimate(withTestShape(EVERYTHING), model, context)).visionCapable).toBe(true);
			expect(imageCount(await transformer(EVERYTHING).transform(context, model))).toBeGreaterThan(0);
		}
	});

	it("images large tool results, the most recent included, keeping small ones as text, and reports per-result savings", async () => {
		const received: Array<{ toolCallId: string; savedTokens: number }>[] = [];
		let sinkModel = "";
		const context = makeContext();
		const result = await transformer(TOOLS_ONLY, (savings, model) => {
			received.push(savings.map(saving => ({ ...saving })));
			sinkModel = model.id;
		}).transform(context, makeModel());

		// Large results (the newest included) → leading text note + PNG frames.
		for (const index of [1, 3]) {
			const imaged = result.messages[index] as ToolResultMessage;
			expect(imaged.content[0]!.type).toBe("text");
			expect(imaged.content.length).toBeGreaterThan(1);
			for (const block of imaged.content.slice(1)) {
				expect(block).toMatchObject({ type: "image", mimeType: "image/png", data: expect.any(String) });
			}
		}
		// Small result fails the savings gate and stays text; the system prompt is untouched.
		expect(result.messages[2]).toBe(context.messages[2]);
		expect(result.systemPrompt).toBe(context.systemPrompt);

		expect(received).toHaveLength(1);
		expect(received[0]!.map(saving => saving.toolCallId)).toEqual(["call_1", "call_3"]);
		expect(received[0]!.every(saving => saving.savedTokens > 0)).toBe(true);
		expect(sinkModel).toBe("test-model");
	});

	it("leaves error tool results text-only even when they are large", async () => {
		const context: Context = {
			messages: [
				userMessage("hi"),
				{ ...toolResult("call_error", LARGE), isError: true },
				toolResult("call_tail", SMALL),
			],
		};
		expect(await transformer().transform(context, makeModel())).toBe(context);
	});

	it("images a large `read` result only for a reader whose catalog rule opts in", async () => {
		const context: Context = {
			systemPrompt: ["system"],
			messages: [userMessage("go"), toolResult("read-1", LARGE, "read"), toolResult("grep-1", LARGE, "grep")],
		};
		const imaged = (message: Message) =>
			message.role === "toolResult" && message.content.slice(1).some(block => block.type === "image");
		// Opus 5.5 opts in; Haiku 5.5 keeps `read` as text while other tools are still imaged.
		const opus = await transformer().transform(context, makeModel({ id: "claude-opus-5-5" }));
		expect(opus.messages.map(imaged)).toEqual([false, true, true]);
		const haiku = await transformer().transform(context, makeModel({ id: "claude-haiku-5-5" }));
		expect(haiku.messages[1]).toBe(context.messages[1]);
		expect(haiku.messages.map(imaged)).toEqual([false, false, true]);
		const carbonModel = getBundledModel("google-ai-ultra", "gemini-4-carbon")!;
		const carbon = await transformer().transform(context, carbonModel);
		expect(carbon.messages.map(imaged)).toEqual([false, true, true]);
		// Same-API overrides changing baseUrl, transport, or model id keep `read` as text.
		const customBaseUrl = await transformer().transform(context, {
			...carbonModel,
			baseUrl: "https://proxy.example.com/v1beta",
		});
		expect(customBaseUrl.messages[1]).toBe(context.messages[1]);
		const piNative = await transformer().transform(context, { ...carbonModel, transport: "pi-native" });
		expect(piNative.messages[1]).toBe(context.messages[1]);
		const prefixedCarbon = await transformer().transform(context, { ...carbonModel, id: "acme/gemini-4-carbon" });
		expect(prefixedCarbon.messages[1]).toBe(context.messages[1]);
		const previousHooks = getProviderHooks(carbonModel.provider);
		setProviderHooks(carbonModel.provider, {
			stream: () => {
				throw new Error("unused");
			},
		});
		try {
			const hooked = await transformer().transform(context, carbonModel);
			expect(hooked.messages[1]).toBe(context.messages[1]);
		} finally {
			setProviderHooks(carbonModel.provider, previousHooks);
		}
		const neonModel = getBundledModel("google-ai-ultra", "gemini-4-neon")!;
		const neon = await transformer().transform(context, neonModel);
		expect(neon.messages[1]).toBe(context.messages[1]);
	});

	describe("read results", () => {
		const opus = makeModel({ id: "claude-opus-5-5" });
		const readContext = (...results: ToolResultMessage[]): Context => ({
			systemPrompt: ["system"],
			messages: [userMessage("go"), ...results],
		});

		it("renders indentation as count brackets and keeps the snapshot header as text", async () => {
			// Tab, space, mixed, and unindented rows, as a hashline read prints them.
			const indents = ["\t\t", "    ", "\t  ", ""];
			const rows: string[] = [];
			for (let line = 1; rows.join("\n").length < DEFAULT_CAPACITY * 2; line++) {
				rows.push(`${line}:${indents[line % indents.length]}${denseText(2)}`);
			}
			// A collapsed block keeps its head's indentation after `N-M:`; whitespace after an in-row
			// U+2028 is not a line start; a row opening with a count bracket gets `[0]` (or its indentation) first.
			const last = rows.length;
			rows.push(
				`${last + 1}-${last + 30}:\tcollapsed() { … }`,
				`${last + 31}:x\u2028  y`,
				`${last + 32}:[·4]literal`,
				`${last + 33}:\t[0]literal`,
			);
			const header = "[src/indented.ts#1F2E]";
			const raw = `${header}\n${rows.join("\n")}`;
			const context = readContext(toolResult("read-1", raw, "read"));
			const rendered = spyRendered();
			const result = await transformer().transform(context, opus);
			const swapped = result.messages[1] as ToolResultMessage;
			const frames = swapped.content.filter(block => block.type === "image");

			const note = (swapped.content[0] as TextContent).text;
			expect(note.split("\n")).toContain(header);
			const text = rendered()[0]!;
			expect(text).not.toContain(header);
			expect(text.startsWith("1:[·4]w")).toBe(true);
			for (const row of [
				"2:[»1·2]w",
				"3:w",
				"4:[»2]w",
				`${last + 1}-${last + 30}:[»1]collapsed() { … }`,
				`${last + 31}:x\u2028  y`,
				`${last + 32}:[0][·4]literal`,
				`${last + 33}:[»1][0]literal`,
			]) {
				expect(text).toContain(`\n${row}`);
			}
			expect(text).not.toMatch(/^[\d-]+:[ \t]/m);

			// Planning counts frames on the encoded body, so /context and the image cap see the request.
			const shape = snapcompact.resolveShape(opus, TEST_SHAPE);
			expect(await snapcompact.frames(raw, { shape })).toBeLessThan(frames.length);
			const estimated = await estimate(withTestShape(TOOLS_ONLY), opus, context);
			expect(estimated.toolResults?.frames).toBe(frames.length);
			// The header and legend still go out as text, so they are not counted as saved.
			const tokenizer = new Tokenizer(opus);
			const kept = tokenizer.countTokens(note) - tokenizer.countTokens(toolResultNote);
			expect(kept).toBeGreaterThan(0);
			expect(estimated.toolResults?.textTokens).toBe(tokenizer.countTokens(raw) - kept);
		});

		it("treats a leading `N:` as content in a read without line numbers", async () => {
			// `200:`/`404:` look like row prefixes but do not count up; a prefix-shaped row
			// followed by a count bracket is marked `[0]` so it cannot read as encoded.
			const rows = ["200:  OK", "404:  Not found", "responses:"];
			while (rows.join("\n").length < DEFAULT_CAPACITY * 2) rows.push(`  ${denseText(2)}`);
			rows.push("500|[·4]literal");
			const rendered = spyRendered();
			await transformer().transform(readContext(toolResult("read-raw", rows.join("\n"), "read")), opus);
			expect(rendered()[0]!.startsWith("200:  OK\n404:  Not found\nresponses:\n[·2]w")).toBe(true);
			expect(rendered()[0]!.endsWith("\n[0]500|[·4]literal")).toBe(true);
		});

		it("brackets a line-number read's rows behind a suffix-resolution notice", async () => {
			// Line-number mode (`N|`, hashlines off) has no header to lift the notice with.
			const notice = "[Path 'a.ts' not found; resolved to 'src/a.ts' via suffix match]";
			const rows = [notice];
			let line = 1;
			for (; rows.join("\n").length < DEFAULT_CAPACITY * 2; line++) rows.push(`${line}|\t\t${denseText(2)}`);
			rows.push(`${line}-${line + 30}|\tcollapsed() { … }`);
			const rendered = spyRendered();
			await transformer().transform(readContext(toolResult("read-numbered", rows.join("\n"), "read")), opus);
			const text = rendered()[0]!;
			expect(text.startsWith(`${notice}\n1|[»2]w`)).toBe(true);
			expect(text).toContain(`\n${line}-${line + 30}|[»1]collapsed() { … }`);
			expect(text).not.toMatch(/\n[\d-]+\|\t/);
		});

		it("trusts the read's recorded metadata over the text's shape", async () => {
			// One huge line: no second row proves numbering.
			const row = `42|    ${denseText(Math.ceil((DEFAULT_CAPACITY * 2) / 7))}`;
			// Raw content opening with a header-shaped line, whose rows count up like `N:` prefixes.
			const raw = [
				"[file.ts#ABCD]",
				...Array.from({ length: Math.ceil((DEFAULT_CAPACITY * 2) / 20) }, (_, i) => `${i + 1}:  ${denseText(2)}`),
			];
			const read = (id: string, text: string, details: ReadToolDetails): ToolResultMessage => ({
				...toolResult(id, text, "read"),
				details,
			});
			const context = readContext(
				read("one-row", row, { rowPrefixes: true }),
				read("raw", raw.join("\n"), { rowPrefixes: false }),
				// A delimited multi-path read nests several headers and row modes: it stays text.
				read("delimited", row, { displayReadTargets: ["a.ts", "b.ts"] }),
			);
			const rendered = spyRendered();
			const result = await transformer().transform(context, opus);
			const [oneRow, rawRows, ...rest] = rendered();
			expect(oneRow!.startsWith("42|[·4]w")).toBe(true);
			expect(rawRows!.startsWith("[file.ts#ABCD]\n1:  w")).toBe(true);
			expect(rawRows).not.toContain("[·");
			expect(rest).toEqual([]);
			expect(result.messages[3]).toBe(context.messages[3]);
		});
	});

	it("applies option changes on the next request, re-rendering cached frames when the shape changes", async () => {
		const options = withTestShape({ renderSystemPrompt: "none", renderToolResults: false });
		const frames = fakeFrames();
		const live = new SnapcompactInlineTransformer(options, undefined, frames.renderer);
		const context = makeContext();
		const widths = () => frames.calls.map(call => call.cellWidth);

		expect(await live.transform(context, makeModel())).toBe(context);
		expect(widths()).toEqual([]);
		// Both large results render once each; the same shape is then served from the frame cache.
		options.renderToolResults = true;
		expect(imageCount(await live.transform(context, makeModel()))).toBeGreaterThan(0);
		await live.transform(context, makeModel());
		expect(widths()).toEqual([6, 6]);

		options.shape = "8x13-bw";
		expect(imageCount(await live.transform(context, makeModel()))).toBeGreaterThan(0);
		expect(widths()).toEqual([6, 6, 8, 8]);
	});

	it("caches real renders across turns: identical input reuses the same frames", async () => {
		const rendered = spyRendered();
		const cached = transformer(EVERYTHING);
		const first = await cached.transform(makeContext(), makeModel());
		const renders = rendered().length;
		expect(renders).toBeGreaterThan(0);
		const second = await cached.transform(makeContext(), makeModel());
		expect(rendered()).toHaveLength(renders);
		const framesOf = (context: Context) => (context.messages[1] as ToolResultMessage).content.slice(1);
		expect(framesOf(second)).toHaveLength(framesOf(first).length);
		framesOf(first).forEach((frame, i) => expect(framesOf(second)[i]).toBe(frame));
	});

	it("compacts text in mixed tool results while preserving every source image and the input context", async () => {
		const options = withTestShape(EVERYTHING);
		const frames = fakeFrames();
		const toolImage: ImageContent = {
			type: "image",
			data: "dG9vbC1pbWFnZS1ieXRlcw==",
			mimeType: "image/webp",
			detail: "original",
			providerFile: { provider: "anthropic", id: "file_tool_source" },
			url: "https://images.example.invalid/tool-source.webp",
		};
		const secondToolImage: ImageContent = {
			type: "image",
			data: "c2Vjb25kLXRvb2wtaW1hZ2UtYnl0ZXM=",
			mimeType: "image/png",
		};
		const userImage: ImageContent = { type: "image", data: "dXNlci1pbWFnZS1ieXRlcw==", mimeType: "image/png" };
		const userContent: (TextContent | ImageContent)[] = [{ type: "text", text: "inspect both images" }, userImage];
		const mixedContent: (TextContent | ImageContent)[] = [
			{ type: "text", text: LARGE },
			toolImage,
			{ type: "text", text: "mixed result text tail" },
			secondToolImage,
		];
		const context: Context = {
			systemPrompt: [LARGE],
			messages: [
				{ role: "user", content: userContent, timestamp: 0 },
				{ ...toolResult("call_mixed", LARGE), content: mixedContent },
				toolResult("call_newest", SMALL),
			],
		};
		const pristine = structuredClone(context);
		const { messages: originalMessages, systemPrompt: originalSystemPrompt } = context;
		const model = makeModel();

		const estimated = await estimate(options, model, context);
		const result = await new SnapcompactInlineTransformer(options, undefined, frames.renderer).transform(
			context,
			model,
		);

		expect(estimated.toolResults?.swapped).toBe(1);
		expect(estimated.systemPrompt?.applied).toBe(true);
		const swapped = result.messages[1] as ToolResultMessage;
		const toolImageIndex = swapped.content.indexOf(toolImage);
		const secondToolImageIndex = swapped.content.indexOf(secondToolImage);
		expect(swapped.content[0]).toEqual({
			type: "text",
			text: expect.stringContaining("source-image position markers"),
		});
		expect(toolImageIndex).toBe(estimated.toolResults!.frames + 2);
		expect(secondToolImageIndex).toBe(swapped.content.length - 1);
		const frameBlocks = swapped.content.slice(1, toolImageIndex - 1);
		expect(frameBlocks).toHaveLength(estimated.toolResults!.frames);
		expect(frameBlocks.every(block => block.type === "image")).toBe(true);
		for (const [index, n] of [
			[toolImageIndex, 1],
			[secondToolImageIndex, 2],
		] as const) {
			expect(swapped.content[index - 1]).toEqual({
				type: "text",
				text: `[Original source image ${n}; corresponds to its marker in the compacted text.]`,
			});
		}
		// Source images go out as the same, unmodified objects.
		expect(swapped.content[toolImageIndex]).toBe(toolImage);
		expect(swapped.content[secondToolImageIndex]).toBe(secondToolImage);
		const mixedText = frames.calls.map(call => call.text).find(text => text.includes("mixed result text tail"))!;
		const at = (needle: string) => mixedText.indexOf(needle);
		expect(mixedText).toContain("[Source image 1 was attached here in the original tool result.]");
		expect(at("[Source image 1")).toBeLessThan(at("mixed result text tail"));
		expect(at("mixed result text tail")).toBeLessThan(at("[Source image 2"));
		expect(result.messages[2]).toBe(context.messages[2]);

		const carrier = result.messages[0] as { content: (TextContent | ImageContent)[] };
		const systemFrames = carrier.content.slice(1, carrier.content.length - userContent.length);
		expect(systemFrames).toHaveLength(estimated.systemPrompt!.frames);
		expect(systemFrames.every(block => block.type === "image")).toBe(true);
		expect(carrier.content.at(-1)).toBe(userImage);
		expect(result.systemPrompt).not.toBe(context.systemPrompt);

		// Persisted history shares these references: nothing in the input may change.
		expect(context).toEqual(pristine);
		expect(context.messages).toBe(originalMessages);
		expect(context.systemPrompt).toBe(originalSystemPrompt);
		expect((context.messages[0] as { content: unknown }).content).toBe(userContent);
		expect((context.messages[1] as ToolResultMessage).content).toBe(mixedContent);
	});

	it("replaces a large system prompt with a stub and rides frames on the first user message", async () => {
		const longPrompt = denseText(3000);
		const context: Context = {
			systemPrompt: [longPrompt],
			messages: [userMessage("do the thing"), toolResult("call_1", SMALL)],
		};
		const result = await transformer({ renderSystemPrompt: "all", renderToolResults: false }).transform(
			context,
			makeModel(),
		);

		expect(result.systemPrompt).toHaveLength(1);
		expect(result.systemPrompt![0]!.length).toBeLessThan(500);
		const carrier = result.messages[0] as { content: (TextContent | ImageContent)[] };
		expect(carrier.content[0]!.type).toBe("text");
		expect(carrier.content.some(block => block.type === "image")).toBe(true);
		expect(carrier.content.at(-1)).toEqual({ type: "text", text: "do the thing" });
	});

	it("moves only loaded context-file instructions when AGENTS.md mode is selected", async () => {
		const longContext = denseText(3000);
		const context: Context = {
			systemPrompt: [
				`Core instructions.\n\n<repo-rules>\nYou MUST follow the context files below for all tasks:\n<file path="AGENTS.md">\n${longContext}\n</file>\n</repo-rules>\n\nToday is 2026-06-12.`,
				"Final system block.",
			],
			messages: [userMessage("do the thing")],
		};
		const result = await transformer({ renderSystemPrompt: "agents-md", renderToolResults: false }).transform(
			context,
			makeModel(),
		);

		expect(result.systemPrompt).toHaveLength(2);
		expect(result.systemPrompt![0]).toContain("Core instructions.");
		expect(result.systemPrompt![0]).toContain("Today is 2026-06-12.");
		expect(result.systemPrompt![0]).not.toContain(longContext);
		expect(result.systemPrompt![1]).toBe("Final system block.");
		const carrier = result.messages[0] as { content: (TextContent | ImageContent)[] };
		expect((carrier.content[0] as TextContent).text).toContain("CONTEXT FILE INSTRUCTIONS");
		expect(carrier.content.some(block => block.type === "image")).toBe(true);
		expect(carrier.content.at(-1)).toEqual({ type: "text", text: "do the thing" });
	});

	it("keeps a small system prompt as text and skips when no user message exists", async () => {
		const promptOnly = transformer({ renderSystemPrompt: "all", renderToolResults: false });
		const small: Context = { systemPrompt: ["Be terse."], messages: [userMessage("hi")] };
		expect(await promptOnly.transform(small, makeModel())).toBe(small);
		const noUser: Context = { systemPrompt: [denseText(3000)], messages: [toolResult("call_1", SMALL)] };
		expect(await promptOnly.transform(noUser, makeModel())).toBe(noUser);
	});

	it("never rasterizes tool results under the 3k-token floor, even when frames are cheaper", async () => {
		// ~1.7k tokens: on the google shape (1 frame ≈ 1120 tokens) the savings gate alone would rasterize this.
		const context: Context = { messages: [userMessage("go"), toolResult("call_1", denseText(900))] };
		const result = await new SnapcompactInlineTransformer(TOOLS_ONLY).transform(
			context,
			makeModel({ api: "google-generative-ai", provider: "google" }),
		);
		expect(result).toBe(context);
	});

	it("respects the per-provider image budget for unknown providers", async () => {
		const context: Context = {
			messages: [userMessage("go"), ...[1, 2, 3, 4].map(n => toolResult(`call_${n}`, LARGE))],
		};
		// Unknown provider → budget 5; each LARGE needs 2 frames, so call_3 and call_4 stay text.
		const result = await transformer().transform(context, makeModel({ provider: "groq" }));
		expect(imageCount(result)).toBeLessThanOrEqual(5);
		expect(result.messages[3]).toBe(context.messages[3]);
		expect(result.messages[4]).toBe(context.messages[4]);
	});

	it("leaves results as text once their frames would overfill the host's per-turn image limit", async () => {
		const context: Context = {
			messages: [userMessage("go"), ...[1, 2, 3, 4].map(n => toolResult(`call_${n}`, LARGE))],
		};
		// The request may carry 200 images but one turn only 5: a dropped frame would lose the text it replaced.
		const model: Model = { ...makeModel(), imageCountBudget: 200, turnImageCountBudget: 5 };
		const result = await transformer().transform(context, model);
		expect(imageCount(result)).toBe(4);
		expect(result.messages[3]).toBe(context.messages[3]);
		expect(result.messages[4]).toBe(context.messages[4]);
	});

	it("truthfully skips swaps when source images consume the provider budget", async () => {
		const options = withTestShape(EVERYTHING);
		const sourceImages: ImageContent[] = Array.from({ length: 5 }, (_, index) => ({
			type: "image",
			data: String(index).repeat(4),
			mimeType: "image/png",
		}));
		const context: Context = {
			systemPrompt: [LARGE],
			messages: [
				{ role: "user", content: [{ type: "text", text: "go" }, sourceImages[0]!], timestamp: 0 },
				{ ...toolResult("call_mixed", LARGE), content: [{ type: "text", text: LARGE }, ...sourceImages.slice(1)] },
				toolResult("call_newest", LARGE),
			],
		};
		const model = makeModel({ provider: "groq" });
		const estimated = await estimate(options, model, context);
		expect(estimated.toolResults).toMatchObject({ total: 2, swapped: 0, savedTokens: 0 });
		expect(estimated.systemPrompt).toMatchObject({ applied: false, reason: "budget" });
		expect(estimated.savedTokens).toBe(0);
		expect(await new SnapcompactInlineTransformer(options).transform(context, model)).toBe(context);
	});

	describe("cap retractions", () => {
		const groq = makeModel({ provider: "groq" });

		it("stamps a cap retraction of an already-sent result so thinking bound to its frames is dropped", async () => {
			const stable = transformer();
			const history: Message[] = [
				{ ...userMessage("go"), timestamp: 1 },
				{ ...toolResult("call_1", LARGE), timestamp: 2 },
				thinkingTurn(3, "next"),
				{ ...toolResult("call_2", LARGE), timestamp: 4 },
				thinkingTurn(5, "done"),
			];
			const sent = await stable.transform({ messages: history }, groq);
			expect(imageCount({ messages: [sent.messages[1]!] })).toBe(2);
			expect(imageCount({ messages: [sent.messages[3]!] })).toBe(2);

			// Two pasted screenshots put the 5-image fallback cap at 6, so call_2 goes back to text.
			const after = await stable.transform({ messages: [...history, paste(6), thinkingTurn(7, "seen")] }, groq);
			expect(after.messages[1]).toEqual(sent.messages[1]);
			expect(imageCount(after)).toBe(4);
			const retracted = after.messages[3] as ToolResultMessage;
			expect(retracted.content).toEqual(history[3]!.content as ToolResultMessage["content"]);
			expect(retracted.prunedAt).toBe(6);
			// A prefix-binding provider drops only the thinking minted against the frames.
			expect(thinkingKept(after.messages)).toEqual({ 3: true, 5: false, 7: true });
		});

		describe("sent-form memory", () => {
			/** Four frames on the test shape, still clearing the savings gate. */
			const HUGE = denseText(Math.ceil((DEFAULT_CAPACITY * 3.4) / 7));
			const screenshots = (timestamp: number): Message => ({
				role: "user",
				content: [{ type: "text", text: "go" }, screenshot, screenshot],
				timestamp,
			});
			/** The same user turn after its screenshots left the context (pruned). */
			const imagesGone = (timestamp: number): Message => ({ ...userMessage("go"), timestamp });
			const withEpoch = (epoch: () => number) => {
				const inline = new SnapcompactInlineTransformer(withTestShape(TOOLS_ONLY));
				const sent = new SentImages({ epoch });
				return { transform: (context: Context, model: Model) => inline.transform(context, model, sent) };
			};

			it("keeps a result sent as text when the cap was full after an earlier image leaves", async () => {
				const stable = withEpoch(() => 0);
				const tail: Message[] = [
					{ ...toolResult("call_1", LARGE), timestamp: 2 },
					{ ...toolResult("call_2", LARGE), timestamp: 3 },
				];
				const sent = await stable.transform({ messages: [screenshots(1), ...tail] }, groq);
				// 2 screenshots + 2 frames leave no room for call_2's 2 frames under the cap of 5.
				expect(imageCount({ messages: [sent.messages[1]!] })).toBe(2);
				expect(sent.messages[2]).toBe(tail[1]);

				const pruned: Context = { messages: [imagesGone(1), ...tail] };
				// Planned afresh, call_2 now fits and would flip to frames.
				expect(imageCount({ messages: [(await transformer().transform(pruned, groq)).messages[2]!] })).toBe(2);
				const after = await stable.transform(pruned, groq);
				expect(after.messages[1]).toEqual(sent.messages[1]);
				expect(after.messages[2]).toBe(tail[1]);
			});

			it("keeps a framed result framed when an earlier image leaves", async () => {
				const stable = withEpoch(() => 0);
				const tail: Message[] = [
					{ ...toolResult("call_big", HUGE), timestamp: 2 },
					{ ...toolResult("call_2", LARGE), timestamp: 3 },
				];
				const sent = await stable.transform({ messages: [screenshots(1), ...tail] }, groq);
				// call_big's 4 frames do not fit behind the screenshots; call_2's 2 do.
				expect(sent.messages[1]).toBe(tail[0]);
				expect(imageCount({ messages: [sent.messages[2]!] })).toBe(2);

				const pruned: Context = { messages: [imagesGone(1), ...tail] };
				// Planned afresh, call_big takes the room and call_2 flips back to text.
				const fresh = await transformer().transform(pruned, groq);
				expect(imageCount({ messages: [fresh.messages[1]!] })).toBe(4);
				expect(fresh.messages[2]).toBe(tail[1]);
				const after = await stable.transform(pruned, groq);
				expect(after.messages[1]).toBe(tail[0]);
				expect(after.messages[2]).toEqual(sent.messages[2]);
			});

			it("resends a cap retraction's stamp while the retracted result stays text", async () => {
				const stable = withEpoch(() => 0);
				const history: Message[] = [
					{ ...userMessage("go"), timestamp: 1 },
					{ ...toolResult("call_a", LARGE), timestamp: 2 },
					thinkingTurn(3),
					{ ...toolResult("call_b", LARGE), timestamp: 4 },
					thinkingTurn(5),
					paste(6),
					thinkingTurn(7),
				];
				const first = await stable.transform({ messages: history }, groq);
				expect((first.messages[3] as ToolResultMessage).prunedAt).toBe(6);

				const next = await stable.transform({ messages: [...history, userMessage("more")] }, groq);
				expect(next.messages.slice(0, history.length)).toEqual(first.messages);
				expect(thinkingKept(next.messages)).toEqual({ 3: true, 5: false, 7: true });
			});

			it("plans afresh once the sent-form epoch moves", async () => {
				let epoch = 0;
				const stable = withEpoch(() => epoch);
				const tail: Message[] = [
					{ ...toolResult("call_1", LARGE), timestamp: 2 },
					{ ...toolResult("call_2", LARGE), timestamp: 3 },
				];
				await stable.transform({ messages: [screenshots(1), ...tail] }, groq);
				const pruned: Context = { messages: [imagesGone(1), ...tail] };
				expect((await stable.transform(pruned, groq)).messages[2]).toBe(tail[1]);

				epoch = 1;
				const after = await stable.transform(pruned, groq);
				expect(imageCount({ messages: [after.messages[1]!] })).toBe(2);
				expect(imageCount({ messages: [after.messages[2]!] })).toBe(2);
			});
		});

		it("stamps a result at the later crossing that retracted it, not the first", async () => {
			const stable = transformer();
			const history: Message[] = [
				{ ...userMessage("go"), timestamp: 1 },
				{ ...toolResult("call_a", LARGE), timestamp: 2 },
				thinkingTurn(3),
				{ ...toolResult("call_b", LARGE), timestamp: 4 },
				thinkingTurn(5),
			];
			const sent = await stable.transform({ messages: history }, groq);
			expect(imageCount(sent)).toBe(4);

			// 2 + 2 frames + 2 screenshots > 5: only B reverts, A stays frames.
			const firstCrossing = [...history, paste(6), thinkingTurn(7)];
			const afterFirst = await stable.transform({ messages: firstCrossing }, groq);
			expect(afterFirst.messages[1]).toEqual(sent.messages[1]);
			expect((afterFirst.messages[3] as ToolResultMessage).prunedAt).toBe(6);

			// Two more screenshots push A out too; thinking at 7 was minted against A's frames.
			const afterSecond = await stable.transform({ messages: [...firstCrossing, paste(8), thinkingTurn(9)] }, groq);
			expect(imageCount(afterSecond)).toBe(4);
			expect((afterSecond.messages[1] as ToolResultMessage).prunedAt).toBe(8);
			expect((afterSecond.messages[3] as ToolResultMessage).prunedAt).toBe(6);
			expect(thinkingKept(afterSecond.messages)).toEqual({ 3: false, 5: false, 7: false, 9: true });
		});

		it("stamps a system-prompt retraction at its own crossing after a tool result's", async () => {
			const stable = transformer(EVERYTHING);
			const history: Message[] = [
				{ ...userMessage("go"), timestamp: 1 },
				{ ...toolResult("call_a", LARGE), timestamp: 2 },
				thinkingTurn(3),
			];
			const send = (messages: Message[]) => stable.transform({ systemPrompt: [LARGE], messages }, groq);
			const sent = await send(history);
			expect(imageCount({ messages: [sent.messages[0]!] })).toBe(2);
			expect(imageCount({ messages: [sent.messages[1]!] })).toBe(2);

			// Prompt 2 + A 2 + 2 screenshots > 5: A reverts, the prompt keeps its frames.
			const firstCrossing = [...history, paste(4), thinkingTurn(5)];
			const afterFirst = await send(firstCrossing);
			expect(afterFirst.messages[0]).toEqual(sent.messages[0]);
			expect((afterFirst.messages[1] as ToolResultMessage).prunedAt).toBe(4);

			// Prompt 2 + 4 screenshots > 5: the prompt reverts at the second paste.
			const afterSecond = await send([...firstCrossing, paste(6), thinkingTurn(7)]);
			expect(imageCount(afterSecond)).toBe(4);
			expect((afterSecond.messages[0] as Extract<Message, { role: "user" }>).historyRewriteAt).toBe(6);
			expect((afterSecond.messages[1] as ToolResultMessage).prunedAt).toBe(4);
			expect(thinkingKept(afterSecond.messages)).toEqual({ 3: false, 5: false, 7: true });
		});
	});

	it("never changes how an already-sent message goes out as the conversation grows", async () => {
		// Every request must start with the previous request's exact bytes: rewriting an earlier item
		// voids the provider prompt cache and invalidates later signed thinking (prefix binding).
		const options = withTestShape(EVERYTHING);
		const turns: Message[][] = [
			[createAssistantMessage("reading"), toolResult("call_1", LARGE)],
			[createAssistantMessage("reading more"), toolResult("call_2", LARGE)],
			[createAssistantMessage("checking"), toolResult("call_3", SMALL)],
			[createAssistantMessage("one more"), toolResult("call_4", LARGE)],
			[
				createAssistantMessage("done"),
				{ role: "user", content: [{ type: "text", text: "see this" }, screenshot], timestamp: 0 },
			],
		];
		// Anthropic's 90-image cap never binds; the 5-image fallback cap makes prompt and results compete.
		for (const model of [makeModel(), makeModel({ provider: "groq" })]) {
			const stable = new SnapcompactInlineTransformer(options);
			const history: Message[] = [userMessage("start")];
			let previous: Context | undefined;
			for (const turn of turns) {
				history.push(...turn);
				const context: Context = { systemPrompt: [LARGE], messages: [...history] };
				const sent = await stable.transform(context, model);
				// A fresh transformer (a resumed session) reaches the same bytes.
				expect(await new SnapcompactInlineTransformer(options).transform(context, model)).toEqual(sent);
				if (previous) {
					expect(sent.systemPrompt).toEqual(previous.systemPrompt);
					expect(sent.messages.slice(0, previous.messages.length)).toEqual(previous.messages);
				} else {
					// The newest result is imaged on its first send.
					expect(imageCount({ messages: [sent.messages[2]!] })).toBe(2);
				}
				expect(imageCount(sent)).toBeLessThanOrEqual(snapcompact.providerImageBudget(model));
				previous = sent;
			}
		}
	});
});

describe("planInlineSwaps", () => {
	const shape = snapcompact.resolveShape({ api: "anthropic-messages" });
	const toolOnly = { renderSystemPrompt: "none" as const, renderToolResults: true };
	const promptOnly = { renderSystemPrompt: "all" as const, renderToolResults: false };

	it("skips error, empty, below-floor, and below-margin candidates", () => {
		const plan = planInlineSwaps({
			options: toolOnly,
			shape,
			imageLimit: 90,
			existingImages: 0,
			toolResults: [
				{ id: "empty", textTokens: 0, frames: 0, imagesThrough: 0 },
				{ id: "small", textTokens: 2999, frames: 1, imagesThrough: 0 },
				// 2 frames ≈ 6272 image tokens > 6900 * 0.9 — margin gate rejects.
				{ id: "margin", textTokens: 6900, frames: 2, imagesThrough: 0 },
				{ id: "err", textTokens: 10000, frames: 2, isError: true, imagesThrough: 0 },
				{ id: "ok", textTokens: 10000, frames: 2, imagesThrough: 0 },
				{ id: "newest", textTokens: 10000, frames: 2, imagesThrough: 0 },
			],
			systemPrompt: undefined,
			hasUserMessage: true,
			imageReadResults: false,
		});
		expect(plan.toolResults.map(swap => swap.id)).toEqual(["ok", "newest"]);
	});

	it("skips candidates over the cap at their position but keeps trying smaller ones", () => {
		const plan = planInlineSwaps({
			options: toolOnly,
			shape,
			imageLimit: 3,
			existingImages: 0,
			toolResults: [
				{ id: "a", textTokens: 10000, frames: 2, imagesThrough: 0 },
				{ id: "b", textTokens: 10000, frames: 2, imagesThrough: 0 },
				{ id: "c", textTokens: 5000, frames: 1, imagesThrough: 0 },
				{ id: "d", textTokens: 10000, frames: 2, imagesThrough: 0 },
			],
			systemPrompt: undefined,
			hasUserMessage: true,
			imageReadResults: false,
		});
		expect(plan.toolResults.map(swap => swap.id)).toEqual(["a", "c"]);
	});

	it("decides each item from the images before it and, over the cap, gives back the newest swaps first", () => {
		const input = {
			options: { renderSystemPrompt: "all" as const, renderToolResults: true },
			shape,
			imageLimit: 6,
			existingImages: 0,
			toolResults: [
				{ id: "a", textTokens: 10000, frames: 2, imagesThrough: 0 },
				{ id: "b", textTokens: 10000, frames: 2, imagesThrough: 0 },
			],
			systemPrompt: { textTokens: 10000, frames: 2, imagesThrough: 0 },
			hasUserMessage: true,
			imageReadResults: false,
		};
		const first = planInlineSwaps(input);
		expect(first.systemPrompt).toBeDefined();
		expect(first.toolResults.map(swap => swap.id)).toEqual(["a", "b"]);

		// A newer result that no longer fits stays text; the prompt keeps its frames.
		const grown = planInlineSwaps({
			...input,
			toolResults: [...input.toolResults, { id: "c", textTokens: 10000, frames: 2, imagesThrough: 0 }],
		});
		expect(grown.systemPrompt).toEqual(first.systemPrompt);
		expect(grown.toolResults.map(swap => swap.id)).toEqual(["a", "b"]);

		// A screenshot after the swaps pushes the request over the cap: the
		// newest swap gives its frames back, older decisions hold.
		const overCap = planInlineSwaps({ ...input, existingImages: 1 });
		expect(overCap.systemPrompt).toEqual(first.systemPrompt);
		expect(overCap.toolResults.map(swap => swap.id)).toEqual(["a"]);
	});

	it("retracts in quarter-cap steps so images arriving within a step retract nothing further", () => {
		// Cap 20 → step 5; twenty 1-frame swaps fill it exactly.
		const input = {
			options: toolOnly,
			shape,
			imageLimit: 20,
			existingImages: 0,
			toolResults: Array.from({ length: 20 }, (_, index) => ({
				id: `t${index}`,
				textTokens: 5000,
				frames: 1,
				imagesThrough: 0,
			})),
			systemPrompt: undefined,
			hasUserMessage: true,
			imageReadResults: false,
		};
		const retractedFor = (existingImages: number) =>
			planInlineSwaps({ ...input, existingImages }).retracted.toolResults.map(swap => swap.id);
		const kept = (existingImages: number) =>
			planInlineSwaps({ ...input, existingImages }).toolResults.map(swap => swap.id);

		expect(retractedFor(0)).toEqual([]);
		const firstStep = ["t19", "t18", "t17", "t16", "t15"];
		// One image over retracts a whole step; the next four fit in the room it left.
		for (const existing of [1, 2, 3, 4, 5]) {
			expect(retractedFor(existing)).toEqual(firstStep);
			expect(kept(existing)).toEqual(input.toolResults.slice(0, 15).map(swap => swap.id));
		}
		// The sixth crosses into the next step: exactly one more step comes back.
		expect(retractedFor(6)).toEqual([...firstStep, "t14", "t13", "t12", "t11", "t10"]);
	});

	it("gates the system prompt on frame cap, savings margin, and a carrier user message", () => {
		const base = {
			options: promptOnly,
			shape,
			imageLimit: 90,
			existingImages: 0,
			toolResults: [],
			hasUserMessage: true,
			imageReadResults: false,
		};
		// 7 frames exceeds the 6-frame system prompt cap.
		expect(
			planInlineSwaps({ ...base, systemPrompt: { textTokens: 100000, frames: 7, imagesThrough: 0 } }).systemPrompt,
		).toBeUndefined();
		// 6 frames ≈ 18816 ≤ 30000 * 0.9 — fits.
		expect(
			planInlineSwaps({ ...base, systemPrompt: { textTokens: 30000, frames: 6, imagesThrough: 0 } }).systemPrompt,
		).toBeDefined();
		// 2 frames ≈ 6272 > 6900 * 0.9 — margin gate rejects.
		expect(
			planInlineSwaps({ ...base, systemPrompt: { textTokens: 6900, frames: 2, imagesThrough: 0 } }).systemPrompt,
		).toBeUndefined();
		// No user message to carry the frames.
		expect(
			planInlineSwaps({
				...base,
				hasUserMessage: false,
				imageReadResults: false,
				systemPrompt: { textTokens: 30000, frames: 6, imagesThrough: 0 },
			}).systemPrompt,
		).toBeUndefined();
	});
});

describe("estimateInlineSavings", () => {
	const promptOnly = { renderSystemPrompt: "all", renderToolResults: false, shape: TEST_SHAPE } as const;

	it("assumes the next request carries a user message even with empty history", async () => {
		const model = makeModel();
		const estimated = await estimate(promptOnly, model, { systemPrompt: [LARGE], messages: [] });
		expect(estimated.visionCapable).toBe(true);
		expect(estimated.systemPrompt).toMatchObject({ applied: true, frames: 2 });
		// Anthropic wire, unclassified model: the high-res tier's 56² per 1568px frame.
		expect(snapcompact.resolveShape(model, TEST_SHAPE).frameTokenEstimate).toBe(56 * 56);
		const prompt = estimated.systemPrompt!;
		expect(prompt.imageTokens).toBe(prompt.frames * 56 * 56);
		expect(prompt.savedTokens).toBe(prompt.textTokens - prompt.imageTokens);
		expect(estimated.savedTokens).toBe(prompt.savedTokens);
		expect(estimated.savedTokens).toBeGreaterThan(0);
		expect(estimated.toolResults).toBeUndefined();
	});

	it("explains why a small system prompt stays text", async () => {
		const estimated = await estimate(promptOnly, makeModel(), { systemPrompt: ["Be terse."], messages: [] });
		expect(estimated.systemPrompt).toMatchObject({ applied: false, reason: "margin" });
		expect(estimated.savedTokens).toBe(0);
	});

	it("matches what the transform actually swaps on the same context", async () => {
		const context = makeContext();
		const model = makeModel();
		const estimated = await estimate(withTestShape(EVERYTHING), model, context);
		const result = await transformer(EVERYTHING).transform(context, model);

		const imaged = result.messages.filter(
			message => message.role === "toolResult" && message.content.some(block => block.type === "image"),
		).length;
		expect(estimated.toolResults).toMatchObject({ total: 3, swapped: imaged });
		expect(estimated.toolResults!.savedTokens).toBe(
			estimated.toolResults!.textTokens - estimated.toolResults!.imageTokens,
		);
		// The tiny two-part system prompt stays text in both paths.
		expect(estimated.systemPrompt?.applied).toBe(false);
		expect(result.systemPrompt).toBe(context.systemPrompt);
	});
});
