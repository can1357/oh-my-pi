import { expect, vi } from "bun:test";
import type { Api, AssistantMessage, Context, ImageContent, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { EVAL_HANDLE_CONCURRENCY, evalRequestSlots } from "../../src/eval/completion-bridge";

export function makeModel(provider: string, id: string, extra: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 1 },
		contextWindow: 128000,
		maxTokens: 4096,
		...extra,
	} as Model<Api>;
}

export function assistant(opts: {
	text?: string;
	toolCall?: { name: string; arguments: Record<string, unknown> };
	stopReason?: AssistantMessage["stopReason"];
	errorMessage?: string;
	cost?: number;
}): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	if (opts.text) content.push({ type: "text", text: opts.text });
	if (opts.toolCall) {
		content.push({ type: "toolCall", id: "tc-1", name: opts.toolCall.name, arguments: opts.toolCall.arguments });
	}
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "p",
		model: "smol",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: opts.cost ?? 0 },
		},
		stopReason: opts.stopReason ?? "stop",
		errorMessage: opts.errorMessage,
		timestamp: Date.now(),
	};
}

/** 1x1 PNGs; judges upscale them before sending. */
export const IMAGE_ONE: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	mimeType: "image/png",
};
export const IMAGE_TWO: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
	mimeType: "image/png",
};

export async function expectUpscaledImage(images: unknown[] | undefined, original: ImageContent): Promise<void> {
	expect(images).toHaveLength(1);
	const image = images![0] as ImageContent;
	expect(image.data).not.toBe(original.data);
	const metadata = await new Bun.Image(Buffer.from(image.data, "base64")).metadata();
	expect(Math.min(metadata.width, metadata.height)).toBeGreaterThanOrEqual(200);
}

export interface CapturedPrompt {
	prompt: string;
	images: ImageContent[];
}

/** The user message of a completion request as prompt text plus its image blocks. */
export function userPrompt(context: Context): CapturedPrompt {
	const content = context.messages.find(message => message.role === "user")?.content;
	return {
		prompt: typeof content === "string" ? content : JSON.stringify(content),
		images: Array.isArray(content) ? content.filter((block): block is ImageContent => block.type === "image") : [],
	};
}

/** Answers every completion with `text`, reporting the attempt and recording each user prompt. */
export function captureCompletions(text: string, cost = 0) {
	const prompts: CapturedPrompt[] = [];
	const spy = vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
		prompts.push(userPrompt(context));
		const message = assistant({ text, cost });
		options?.onAttempt?.(message);
		return message;
	});
	return { prompts, spy };
}

/** An image-source list whose first read calls `onLoad`, so tests can see when loading starts. */
export function trapImageSources(onLoad: () => void): unknown[] {
	const sources: unknown[] = [];
	Object.defineProperty(sources, "0", {
		get: () => {
			onLoad();
			return "";
		},
	});
	return sources;
}

/**
 * Holds every shared eval request slot while `fn` runs; `releaseOne` frees one. Afterwards asserts the
 * work under test returned the slot it took.
 */
export async function withSaturatedEvalSlots(fn: (releaseOne: () => void) => Promise<void>): Promise<void> {
	let held = 0;
	try {
		for (; held < EVAL_HANDLE_CONCURRENCY; held++) await evalRequestSlots.acquire();
		await fn(() => {
			evalRequestSlots.release();
			held--;
		});
		const controller = new AbortController();
		const admission = evalRequestSlots.acquire(controller.signal).then(
			() => true,
			() => false,
		);
		controller.abort();
		const acquired = await admission;
		if (acquired) evalRequestSlots.release();
		expect(acquired).toBe(true);
	} finally {
		for (; held > 0; held--) evalRequestSlots.release();
	}
}
