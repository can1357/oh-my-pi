import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { signal } from "@oh-my-pi/pi-tui";
import {
	BlockUnitCounter,
	buildDisplayMessage,
	CATCHUP_FRAMES,
	MIN_STEP,
	nextStep,
	STREAMING_REVEAL_FRAME_MS,
	StreamingRevealController,
	visibleUnits,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/streaming-reveal";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import { nestedChain } from "../../ai/test/helpers/deep-nesting";

type TextBlock = Extract<AssistantMessage["content"][number], { type: "text" }>;

function makeMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

const text = (value: string) => makeMessage([{ type: "text", text: value }]);
const thinking = (value: string) => ({ type: "thinking" as const, thinking: value });

/** Text (or thinking) of block `index`, failing loudly on a different block type. */
function blockText(message: AssistantMessage, index = 0): string {
	const block = message.content[index];
	if (block?.type === "text") return block.text;
	if (block?.type === "thinking") return block.thinking;
	throw new Error(`Expected text or thinking block at index ${index}`);
}

const tick = (frames = 1) => vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * frames);

/** A controller bound to a recording reveal target; `last()` is the latest rendered text. */
function reveal(options: { smooth?: () => boolean; proseOnly?: () => boolean; initial?: AssistantMessage } = {}) {
	const messages: AssistantMessage[] = [];
	const transientFlags: Array<boolean | undefined> = [];
	const component = { transient: signal(false), message: signal<AssistantMessage | undefined>(undefined) };
	const set = component.message.set;
	component.message.set = (message: AssistantMessage | undefined) => {
		if (message) {
			messages.push(message);
			transientFlags.push(component.transient.peek());
		}
		set(message);
	};
	const controller = new StreamingRevealController({
		getSmoothStreaming: options.smooth ?? (() => true),
		getHideThinkingBlock: () => false,
		getProseOnlyThinking: options.proseOnly ?? (() => true),
	});
	controller.begin(component, options.initial ?? text(""), false);
	const last = (index = 0) => {
		const message = messages.at(-1);
		if (!message) throw new Error("Expected at least one rendered message");
		return blockText(message, index);
	};
	return { controller, messages, transientFlags, last };
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("streaming reveal budget", () => {
	const hidden = thinking("thought");
	const placeholder = { ...thinking("..."), thinkingSignature: "reasoning_content" };
	it.each([
		["slices at grapheme boundaries", [{ type: "text", text: "👨‍👩‍👧‍👦B" }], false, 2, 1, ["👨‍👩‍👧‍👦"], false],
		[
			"smooths shown thinking",
			[thinking("thought"), { type: "text", text: "answer" }],
			false,
			13,
			3,
			["tho", ""],
			false,
		],
		["excludes hidden thinking", [hidden, { type: "text", text: "answer" }], true, 6, 1, ["thought", "a"], true],
		[
			"excludes dot-only reasoning placeholders",
			[placeholder, { type: "text", text: "answer" }],
			false,
			6,
			1,
			["...", "a"],
			true,
		],
		[
			"keeps pure-code thinking visible as an ascii ellipsis",
			[thinking("```js\nconst x = 1;\n```"), { type: "text", text: "answer" }],
			false,
			9,
			3,
			["...", ""],
			false,
		],
	] as const)("%s", (_label, content, hideThinking, units, revealed, shown, passThrough) => {
		const target = makeMessage(structuredClone(content) as unknown as AssistantMessage["content"]);
		const original = structuredClone(target);
		expect(visibleUnits(target, hideThinking)).toBe(units);
		const display = buildDisplayMessage(target, revealed, hideThinking);
		expect(shown.map((_, i) => blockText(display, i))).toEqual([...shown]);
		// The target is never mutated; excluded thinking passes through as the same block.
		expect(target).toEqual(original);
		if (passThrough) expect(display.content[0]).toBe(target.content[0]);
	});

	it("uses an adaptive catchup step with the configured floor", () => {
		expect(nextStep(CATCHUP_FRAMES * 101)).toBe(101);
		expect(nextStep(1)).toBe(MIN_STEP);
		expect(nextStep(MIN_STEP * CATCHUP_FRAMES)).toBe(MIN_STEP);
	});
});

describe("StreamingRevealController", () => {
	it("reveals cumulative targets to the exact final text with monotonic prefixes", () => {
		const r = reveal();
		r.controller.setTarget(text("Hello"), false);
		tick(4);
		r.controller.setTarget(text("Hello world"), false);
		tick(4);
		const rendered = r.messages.map(m => blockText(m));
		expect(rendered.at(-1)).toBe("Hello world");
		for (let i = 1; i < rendered.length; i++) {
			expect(rendered[i].length).toBeGreaterThanOrEqual(rendered[i - 1].length);
			expect("Hello world".startsWith(rendered[i])).toBe(true);
		}
		// Smooth catch-up renders stay transient until the final message_end render.
		expect(r.transientFlags.every(flag => flag === true)).toBe(true);
	});

	it("keeps grapheme counts correct when an append extends the final cluster", () => {
		const r = reveal();
		r.controller.setTarget(text("ab👨"), false);
		tick();
		// "👨" + "\u200D👩" merge into one cluster: the cached count must re-segment it.
		r.controller.setTarget(text("ab👨\u200D👩x"), false);
		tick(6);
		expect(r.last()).toBe("ab👨\u200D👩x");
	});

	it("renders full transient targets immediately when smoothing is disabled, refreshing prose-only", () => {
		let proseOnly = true;
		const code = makeMessage([thinking("```js\nconst x = 1;\n```")]);
		const r = reveal({ smooth: () => false, proseOnly: () => proseOnly, initial: code });
		expect(r.last()).toBe("...");
		proseOnly = false;
		r.controller.setTarget(code, false);
		expect(r.last()).toBe("```js\nconst x = 1;\n```");
		r.controller.setTarget(text("chunky"), false);
		const updates = r.messages.length;
		tick(10);
		expect(r.last()).toBe("chunky");
		expect(r.messages).toHaveLength(updates);
		expect(r.transientFlags).toEqual([true, true, true]);
	});

	it("stop halts pending ticker updates", () => {
		const r = reveal();
		r.controller.setTarget(text("abcdefghi"), false);
		tick();
		r.controller.stop();
		const updates = r.messages.length;
		tick(10);
		expect(r.messages).toHaveLength(updates);
	});

	it("snaps to full text when a tool call arrives mid-reveal", () => {
		const r = reveal();
		r.controller.setTarget(text("abcdefghi"), false);
		tick();
		expect(r.last()).toBe("abc");
		// The target never carries the toolCall block; the boundary is signalled explicitly.
		r.controller.setTarget(text("abcdefghi"), true);
		const updates = r.messages.length;
		tick(10);
		expect(r.last()).toBe("abcdefghi");
		expect(r.messages).toHaveLength(updates);
	});

	it("snaps to full text when a tool call arrives before the first reveal tick (#10318)", () => {
		const r = reveal();
		r.controller.setTarget(text("Let me wait for that result."), true);
		expect(r.last()).toBe("Let me wait for that result.");
	});

	it("coalesces caught-up target deltas to at most one render per reveal frame", () => {
		const r = reveal();
		const base = "abcdefghij";
		r.controller.setTarget(text(base), false);
		tick(10);
		const before = r.messages.length;
		let current = base;
		for (let i = 0; i < 30; i++) {
			current += "x";
			r.controller.setTarget(text(current), false);
			vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS / 5);
		}
		// 30 deltas over six frames: at most one render per frame, plus the frame in flight.
		expect(r.messages.length - before).toBeLessThanOrEqual(Math.ceil(30 / 5) + 1);
		tick(20);
		expect(r.last()).toBe(current);
	});

	it.each([
		["a same-budget", "yo"],
		["a trailing", "hi!"],
	])("defers %s delta to the next tick, then idles", (_label, next) => {
		const r = reveal();
		r.controller.setTarget(text("hi"), false);
		tick();
		r.controller.setTarget(text(next), false);
		const before = r.messages.length;
		tick();
		expect(r.messages).toHaveLength(before + 1);
		expect(r.last()).toBe(next);
		tick(4);
		expect(r.messages).toHaveLength(before + 1);
	});

	it("renders toolCall targets synchronously even when a drain is pending", () => {
		const r = reveal();
		r.controller.setTarget(text("hi"), false);
		tick();
		r.controller.setTarget(text("yo"), false);
		const pending = r.messages.length;
		expect(r.last()).toBe("hi");
		r.controller.setTarget(text("yo"), true);
		expect(r.messages).toHaveLength(pending + 1);
		expect(r.last()).toBe("yo");
		tick(4);
		expect(r.messages).toHaveLength(pending + 1);
	});

	it("cancels a pending drain when smooth streaming is turned off", () => {
		let smooth = true;
		const r = reveal({ smooth: () => smooth });
		r.controller.setTarget(text("hi"), false);
		tick();
		r.controller.setTarget(text("yo"), false);
		smooth = false;
		r.controller.setTarget(text("abcdefghij"), false);
		expect(r.last()).toBe("abcdefghij");
		tick();
		expect(r.last()).toBe("abcdefghij");
		r.controller.stop();
	});

	describe("after the tool-call boundary", () => {
		it("skips unchanged targets but repaints a same-length rewrite", () => {
			const r = reveal();
			r.controller.setTarget(text("before tool"), true);
			const snapped = r.messages.length;
			r.controller.setTarget(text("before tool"), true);
			expect(r.messages).toHaveLength(snapped);
			r.controller.setTarget(text("after  tool"), true);
			expect(r.messages).toHaveLength(snapped + 1);
			expect(r.last()).toBe("after  tool");
		});

		// OpenAI Responses rewrites the cumulative output object in place; the snapshot must not alias it.
		it.each([
			["the snapped block", false],
			["a value-equal replacement handed over later", true],
		])("repaints an in-place rewrite of %s", (_label, replace) => {
			const r = reveal();
			const message = text("streamed abc");
			r.controller.setTarget(message, true);
			const snapped = r.messages.length;
			const live = replace ? text("streamed abc") : message;
			r.controller.setTarget(live, true);
			expect(r.messages).toHaveLength(snapped);
			(live.content[0] as TextBlock).text = "streamed xyz";
			r.controller.setTarget(live, true);
			expect(r.messages).toHaveLength(snapped + 1);
			expect(r.last()).toBe("streamed xyz");
		});

		it("repaints an in-place rewrite nested inside a snapped block", () => {
			const r = reveal();
			const block = { type: "text" as const, text: "streamed abc", meta: { revision: 1 } };
			const message = makeMessage([block]);
			r.controller.setTarget(message, true);
			const snapped = r.messages.length;
			r.controller.setTarget(message, true);
			expect(r.messages).toHaveLength(snapped);
			block.meta.revision = 2;
			r.controller.setTarget(message, true);
			expect(r.messages).toHaveLength(snapped + 1);
		});

		// A server tool's input is what the model wrote, any JSON, as deep as `JSON.parse` reads; a web search before a
		// tool call sits in the snapped content, past where `structuredClone` and `Bun.deepEquals` run out of stack.
		it("skips an unchanged target whose server tool input nests 50,000 levels but repaints a changed one", () => {
			const r = reveal();
			const target = (leaf: string) =>
				makeMessage([
					{ type: "text", text: "searching" },
					{
						type: "anthropicServerTool",
						block: {
							type: "server_tool_use",
							id: "srvtoolu_deep",
							name: "web_search",
							input: nestedChain({ leaf }),
						},
					},
				]);
			r.controller.setTarget(target("bottom"), true);
			const snapped = r.messages.length;
			r.controller.setTarget(target("bottom"), true);
			expect(r.messages).toHaveLength(snapped);
			r.controller.setTarget(target("changed"), true);
			expect(r.messages).toHaveLength(snapped + 1);
		});
	});
});

/** Pure Intl.Segmenter grapheme slice, independent of BlockUnitCounter's memoization. */
function refSlice(value: string, units: number): string {
	if (units <= 0) return "";
	let n = 0;
	for (const { index, segment } of segmentGraphemes(value)) {
		if (++n >= units) return value.slice(0, index + segment.length);
	}
	return value;
}

const refCount = (value: string) => [...segmentGraphemes(value)].length;

describe("BlockUnitCounter.slice", () => {
	it("re-segments the boundary cluster when an append extends it (no stale slice)", () => {
		const counter = new BlockUnitCounter();
		expect(counter.slice(0, "a", 1)).toBe("a");
		expect(counter.slice(0, "a\u0301", 1)).toBe("a\u0301");
		const merged = new BlockUnitCounter();
		expect(merged.slice(0, "ab👨", 3)).toBe("ab👨");
		expect(merged.slice(0, "ab👨\u200D👩x", 3)).toBe("ab👨\u200D👩");
	});

	it("keeps block indices independent and matches the reference after a full replacement", () => {
		const counter = new BlockUnitCounter();
		const a = "hello world";
		const b = "café résumé";
		for (let units = 0; units <= refCount(a); units++) expect(counter.slice(0, a, units)).toBe(refSlice(a, units));
		for (let units = 0; units <= refCount(b); units++) expect(counter.slice(1, b, units)).toBe(refSlice(b, units));
		expect(counter.slice(0, a, refCount(a))).toBe(a);
		const replaced = "completely different café content";
		expect(counter.slice(0, replaced, 5)).toBe(refSlice(replaced, 5));
	});

	it("matches the reference under seeded append + monotonic reveal (fuzz)", () => {
		let state = 0x1234abcd;
		const rand = (): number => {
			state ^= state << 13;
			state ^= state >>> 17;
			state ^= state << 5;
			return ((state >>> 0) % 100000) / 100000;
		};
		// Lone combining marks / ZWJ randomly merge into the previous boundary cluster.
		const chunks = ["a", "bc ", "e", "\u0301", "👨", "\u200D👩", "日", "本", "❤️", "xy", " ", "z"];
		const counter = new BlockUnitCounter();
		let value = "";
		let revealed = 0;
		for (let step = 0; step < 400; step++) {
			if (rand() < 0.6 || value.length === 0) value += chunks[Math.floor(rand() * chunks.length)]!;
			// Monotonic advance with an occasional reset to exercise the full re-segment path.
			revealed =
				rand() < 0.05 ? Math.floor(rand() * 3) : Math.min(refCount(value), revealed + 1 + Math.floor(rand() * 6));
			expect(counter.slice(0, value, revealed)).toBe(refSlice(value, revealed));
		}
	});
});
