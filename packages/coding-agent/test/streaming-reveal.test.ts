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
import { formatThinkingForDisplay } from "../src/session/transcript/thinking-display";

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

function textAt(message: AssistantMessage, index: number): string {
	const block = message.content[index];
	if (block?.type !== "text") {
		throw new Error(`Expected text block at index ${index}`);
	}
	return block.text;
}

function thinkingAt(message: AssistantMessage, index: number): string {
	const block = message.content[index];
	if (block?.type !== "thinking") {
		throw new Error(`Expected thinking block at index ${index}`);
	}
	return block.thinking;
}

/** A reveal target recording every render; reusable across visibility flag flips. */
class RecordingComponent {
	messages: AssistantMessage[] = [];
	transientFlags: Array<boolean | undefined> = [];
	readonly transient = signal(false);
	readonly message = signal<AssistantMessage | undefined>(undefined);

	constructor() {
		const set = this.message.set;
		this.message.set = (message: AssistantMessage | undefined) => {
			if (message) {
				this.messages.push(message);
				this.transientFlags.push(this.transient.peek());
			}
			set(message);
		};
	}
}

function latestMessage(component: RecordingComponent): AssistantMessage {
	const message = component.messages.at(-1);
	if (!message) {
		throw new Error("Expected at least one rendered message");
	}
	return message;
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
			"excludes a Responses reasoning filler but keeps the real thought",
			[thinking("reasoning unavailable"), thinking("Check.")],
			false,
			6,
			1,
			["reasoning unavailable", "C"],
			false,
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

	it("keeps the answer at its reveal position when thinking visibility toggles after the answer is reached", async () => {
		// Hiding a long thinking prefix mid-stream must not snap the answer to
		// 100%, and showing it again must not spend the answer's budget on the
		// freshly shown prefix. The aggregate reveal count is spent from the
		// first visible block, so the controller re-anchors per block instead of
		// clamping the old thinking-plus-answer count to the text total.
		const thinking = "reasoning through the answer ".repeat(12);
		const answer = "the visible answer tail that the user is reading".repeat(4);
		let hideThinking = false;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getHideThinkingBlock: () => hideThinking,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "thinking", thinking }]), false);
		// Stream the thinking prefix out, then land the answer mid-reveal, so the
		// reveal position sits inside the answer text, past the whole prefix.
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 4);
		for (let step = 1; step <= 10; step++) {
			const text = answer.slice(0, Math.floor((answer.length * step) / 10));
			controller.setTarget(
				makeMessage([
					{ type: "thinking", thinking },
					{ type: "text", text },
				]),
				false,
			);
			vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
		}
		const revealed = textAt(latestMessage(component), 1);
		expect(revealed.length).toBeGreaterThan(0);
		expect(revealed.length).toBeLessThan(answer.length);

		// Hide the prefix: the answer keeps exactly the units it had revealed.
		hideThinking = true;
		controller.resyncVisibility();
		expect(textAt(latestMessage(component), 1)).toBe(revealed);

		// Show it again: the answer does not give its units back to the prefix.
		hideThinking = false;
		controller.resyncVisibility();
		expect(textAt(latestMessage(component), 1)).toBe(revealed);
		const shownBlock = latestMessage(component).content[0];
		expect(shownBlock?.type).toBe("thinking");
		if (shownBlock?.type === "thinking") {
			expect(shownBlock.thinking.length).toBeGreaterThan(0);
			expect("rawThinking" in shownBlock).toBe(true);
		}
	});

	it("restores the reveal-shaped thinking prefix across a hide/show round trip", async () => {
		// Smooth reveal still part-way through a thinking-only prefix, then two
		// Ctrl+T presses before the answer advances. The hide pass drops the
		// block from view; the show pass must restore the prefix the user already
		// watched stream out. Crediting the whole regenerated block instead
		// flashes the remaining reasoning to completion (#15336).
		const thinking = "reasoning through the problem ".repeat(12);
		const full = formatThinkingForDisplay(thinking, true);
		let hideThinking = false;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getHideThinkingBlock: () => hideThinking,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "thinking", thinking }]), false);
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);
		const partial = thinkingAt(latestMessage(component), 0);
		expect(partial.length).toBeGreaterThan(0);
		expect(partial.length).toBeLessThan(full.length);

		// Hide, then show again while the frontier is still inside thinking.
		hideThinking = true;
		controller.resyncVisibility();
		hideThinking = false;
		controller.resyncVisibility();
		expect(thinkingAt(latestMessage(component), 0)).toBe(partial);

		// The reveal keeps pacing from the restored prefix instead of snapping.
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
		expect(thinkingAt(latestMessage(component), 0).length).toBeGreaterThan(partial.length);
	});

	it("resumes the reveal from the last watched point when hidden thinking keeps growing", async () => {
		// A thinking block that was revealed whole is hidden, the provider appends
		// more reasoning to the SAME block while it stays hidden, and the block is
		// shown again. Crediting the grown block's whole size on show flashes every
		// unit generated while hidden at once, instead of letting the smooth reveal
		// resume from the last point the user watched (#15336).
		const watched = "reasoning through the problem ".repeat(12);
		const grown = `${watched}and the reasoning that arrives while the block is hidden `;
		let hideThinking = false;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getHideThinkingBlock: () => hideThinking,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "thinking", thinking: watched }]), false);
		for (let frame = 0; frame < 40; frame++) {
			if (thinkingAt(latestMessage(component), 0) === formatThinkingForDisplay(watched, true)) break;
			vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
		}
		expect(thinkingAt(latestMessage(component), 0)).toBe(formatThinkingForDisplay(watched, true));

		// Hide the block, and let the provider extend it while it stays hidden.
		hideThinking = true;
		controller.resyncVisibility();
		controller.setTarget(makeMessage([{ type: "thinking", thinking: grown }]), false);

		// Show it again: the block is still the watched prefix, and the reasoning
		// that arrived while it was hidden reveals at the normal pace.
		hideThinking = false;
		controller.resyncVisibility();
		expect(thinkingAt(latestMessage(component), 0)).toBe(formatThinkingForDisplay(watched, true));
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
		expect(thinkingAt(latestMessage(component), 0).length).toBeGreaterThan(
			formatThinkingForDisplay(watched, true).length,
		);
	});

	it("keeps the revealed answer whole when a partially revealed thinking block is shown again", async () => {
		// Hide a leading thinking block while the reveal is still inside it, let
		// the FOLLOWING answer stream in and reveal to completion, then show the
		// block again. The show pass restores the thinking prefix out of the saved
		// spend, but the answer's own units are spent as well: collapsing both
		// into one aggregate count makes buildDisplayMessage spend the SUM off the
		// leading thinking block, so the already-visible answer blanks and
		// retypes while the unseen reasoning jumps forward (#15336).
		const thinking = "reasoning through the problem ".repeat(12);
		const full = formatThinkingForDisplay(thinking, true);
		const answer = "the visible answer tail that the user is reading".repeat(4);
		let hideThinking = false;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getHideThinkingBlock: () => hideThinking,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "thinking", thinking }]), false);
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);
		const partial = thinkingAt(latestMessage(component), 0);
		expect(partial.length).toBeGreaterThan(0);
		expect(partial.length).toBeLessThan(full.length);

		// Hide the block, then let the answer arrive and reveal whole.
		hideThinking = true;
		controller.resyncVisibility();
		controller.setTarget(
			makeMessage([
				{ type: "thinking", thinking },
				{ type: "text", text: answer },
			]),
			false,
		);
		for (let frame = 0; frame < 400; frame++) {
			vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
			const rendered = latestMessage(component).content[1];
			if (rendered?.type === "text" && rendered.text === answer) break;
		}
		expect(textAt(latestMessage(component), 1)).toBe(answer);

		// Show the block again: neither block may pay for the other's units.
		hideThinking = false;
		controller.resyncVisibility();
		expect(thinkingAt(latestMessage(component), 0)).toBe(partial);
		expect(textAt(latestMessage(component), 1)).toBe(answer);

		// The reveal keeps pacing the reasoning, not the answer behind it.
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 2);
		expect(textAt(latestMessage(component), 1)).toBe(answer);
		expect(thinkingAt(latestMessage(component), 0).length).toBeGreaterThan(partial.length);
	});

	it("keeps the full reasoning when a tool call lands while the thinking block is hidden", async () => {
		// Hide a partially revealed thinking block and the provider starts
		// streaming a TOOL CALL before it is shown again: EventController's
		// setTarget snaps at that boundary, which finalizes the leading block
		// whole. Showing thinking afterwards must not prefer the saved partial
		// prefix — the committed copy already carries the whole block, so a show
		// pass that re-arms the timer on the old prefix renders less than the
		// finalized copy above a running tool card and strands the remaining
		// reasoning (#15336).
		const thinking = "reasoning through the problem ".repeat(12);
		const full = formatThinkingForDisplay(thinking, true);
		let hideThinking = false;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getHideThinkingBlock: () => hideThinking,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "thinking", thinking }]), false);
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);
		const partial = thinkingAt(latestMessage(component), 0);
		expect(partial.length).toBeGreaterThan(0);
		expect(partial.length).toBeLessThan(full.length);

		// Hide the block, then let a tool call open while it stays hidden.
		hideThinking = true;
		controller.resyncVisibility();
		controller.setTarget(makeMessage([{ type: "thinking", thinking }]), true);
		expect(thinkingAt(latestMessage(component), 0)).toBe(full);
		// Every tool-argument flush re-enters setTarget at the same boundary and
		// takes the already-snapped early return; the boundary must keep
		// retiring the saved spend on that path too, not only on the first snap.
		controller.setTarget(makeMessage([{ type: "thinking", thinking }]), true);
		controller.setTarget(makeMessage([{ type: "thinking", thinking }]), true);

		// Show it again: the finalized reasoning stays whole, never the old prefix.
		hideThinking = false;
		controller.resyncVisibility();
		expect(thinkingAt(latestMessage(component), 0)).toBe(full);
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);
		expect(thinkingAt(latestMessage(component), 0)).toBe(full);
	});

	it("shows the committed whole reasoning after switching off smooth streaming", async () => {
		// Smooth reveal part-way through a thinking block, then hide it (arming a
		// partial "hidden block spend"), then switch streaming to non-smooth. The
		// non-smooth setTarget finalizes the leading segment whole, so it must
		// retire that saved spend with it. Leaving it armed makes the next show
		// pass replay the STALE partial prefix (Math.min(spent, units)) over the
		// committed whole block: the finalized reasoning regresses to the old
		// partial and retypes, permanently omitting the remaining reasoning the
		// user should have seen finish (#15336).
		const thinking = "reasoning through the problem ".repeat(12);
		const full = formatThinkingForDisplay(thinking, true);
		let hideThinking = false;
		let smooth = true;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => smooth,
			getHideThinkingBlock: () => hideThinking,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "thinking", thinking }]), false);
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);
		const partial = thinkingAt(latestMessage(component), 0);
		expect(partial.length).toBeGreaterThan(0);
		expect(partial.length).toBeLessThan(full.length);

		// Hide the block mid-reveal: a partial latent is armed for a later show.
		hideThinking = true;
		controller.resyncVisibility();

		// Switch to non-smooth streaming: the next setTarget commits the leading
		// segment whole and must spend the saved partial with it.
		smooth = false;
		controller.setTarget(makeMessage([{ type: "thinking", thinking }]), false);

		// Show it again: the committed whole reasoning, never the stale partial.
		hideThinking = false;
		controller.resyncVisibility();
		expect(thinkingAt(latestMessage(component), 0)).toBe(full);
		// The reveal is done in non-smooth mode, so no timer may re-arm and retype.
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);
		expect(thinkingAt(latestMessage(component), 0)).toBe(full);
	});

	it("shows the whole reasoning when smoothing is turned off without a provider delta", async () => {
		// Same round trip as above, but with NO setTarget between the hide and the
		// show: the user disables smooth streaming and toggles thinking back on
		// before the provider streams again. resyncVisibility is then the only
		// path that runs, so it must read the fresh smooth flag itself — restoring
		// the latent partial there re-arms the 30fps timer and retypes reasoning
		// that should render whole (#15336).
		const thinking = "reasoning through the problem ".repeat(12);
		const full = formatThinkingForDisplay(thinking, true);
		let hideThinking = false;
		let smooth = true;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => smooth,
			getHideThinkingBlock: () => hideThinking,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "thinking", thinking }]), false);
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);
		const partial = thinkingAt(latestMessage(component), 0);
		expect(partial.length).toBeGreaterThan(0);
		expect(partial.length).toBeLessThan(full.length);

		hideThinking = true;
		controller.resyncVisibility();
		smooth = false;
		hideThinking = false;
		controller.resyncVisibility();

		expect(thinkingAt(latestMessage(component), 0)).toBe(full);
		// No timer may re-arm, so the rendering cannot regress on later frames.
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);
		expect(thinkingAt(latestMessage(component), 0)).toBe(full);
	});

	it("drops the running typing reveal in one resync when smooth streaming turns off", async () => {
		// The extension text-renderer swap turns smoothing off with no thinking
		// toggle and no provider delta, so resyncVisibility is the only path that
		// runs. It must re-read the smooth flag itself and commit the whole target
		// instead of leaving the tick to keep drawing partial prefixes (#15336).
		const text = "the answer streams in one frame at a time ".repeat(8);
		let smooth = true;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => smooth,
			getHideThinkingBlock: () => false,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "text", text }]), false);
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);
		expect(textAt(latestMessage(component), 0).length).toBeLessThan(text.length);

		smooth = false;
		controller.resyncVisibility();

		expect(textAt(latestMessage(component), 0)).toBe(text);
		// A teleporting reveal never resumes the ticker, so no later frame can
		// put a partial prefix back over the committed block.
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);
		expect(textAt(latestMessage(component), 0)).toBe(text);
	});

	it("keeps a non-smooth start whole through a visibility resync", async () => {
		// A message that started while smoothing was off is revealed whole on
		// frame one. Hiding the thinking block mid-stream and showing it again
		// then resyncs a target whose budgets already cover the whole layout: the
		// resync must keep it whole and must not re-arm the typing timer with a
		// partial prefix, which would replay reasoning the user already read whole.
		const thinking = "reasoning that teleported into view ".repeat(10);
		const full = formatThinkingForDisplay(thinking, true);
		let hideThinking = false;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => false,
			getHideThinkingBlock: () => hideThinking,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "thinking", thinking }]), false);
		expect(thinkingAt(latestMessage(component), 0)).toBe(full);

		hideThinking = true;
		controller.resyncVisibility();
		// Hidden blocks are passed through, but nothing visible is left to reveal.
		expect(visibleUnits(makeMessage([{ type: "thinking", thinking }]), true)).toBe(0);

		hideThinking = false;
		controller.resyncVisibility();
		expect(thinkingAt(latestMessage(component), 0)).toBe(full);
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);
		expect(thinkingAt(latestMessage(component), 0)).toBe(full);
	});

	it("keeps a fully revealed thinking block whole when prose-only expands its fence", async () => {
		// Prose-only mode elides a fenced-code prefix down to a trailing ellipsis.
		// Turning it off expands that prefix back to the full fence, so a block
		// the reveal already consumed whole must stay whole at its new size: a
		// resync that re-credits only the old short size leaves buildDisplayMessage
		// spending the answer's saved units on the expanded fence, which blanks
		// the answer and retypes it as the reveal catches up.
		const thinking = [
			"Analyzing the request before answering.",
			"```js",
			"const value = compute(42);",
			"console.log(value);",
			"```",
		].join("\n");
		const answer = "the visible answer tail that the user is reading".repeat(4);
		let proseOnly = true;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getHideThinkingBlock: () => false,
			getProseOnlyThinking: () => proseOnly,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "thinking", thinking }]), false);
		// Reveal the prose-shaped prefix out completely.
		for (let frame = 0; frame < 40; frame++) {
			if (thinkingAt(latestMessage(component), 0) === formatThinkingForDisplay(thinking, true)) break;
			vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
		}
		expect(thinkingAt(latestMessage(component), 0)).toBe(formatThinkingForDisplay(thinking, true));

		// Stream the answer in faster than the reveal paces it, so the frontier
		// ends up past the whole prefix and inside the answer.
		for (let end = 10; end <= answer.length; end += 10) {
			controller.setTarget(
				makeMessage([
					{ type: "thinking", thinking },
					{ type: "text", text: answer.slice(0, end) },
				]),
				false,
			);
			vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
		}
		const revealedBefore = textAt(latestMessage(component), 1);
		expect(revealedBefore.length).toBeGreaterThan(0);
		expect(revealedBefore.length).toBeLessThan(answer.length);

		// Prose-only off: the fence expands, and the answer must not pay for it.
		proseOnly = false;
		controller.resyncVisibility();
		expect(textAt(latestMessage(component), 1)).toBe(revealedBefore);
		// The prefix was fully consumed, so it renders whole at the expanded size.
		expect(thinkingAt(latestMessage(component), 0)).toBe(formatThinkingForDisplay(thinking, false));
	});

	it("keeps a fully revealed thought whole when a hidden block changes format", async () => {
		// A prose-only fenced thinking block the reveal consumed whole is hidden,
		// the prose mode is switched off while the block stays hidden, and it is
		// shown again: the raw layout is far longer than the prose one, so
		// restoring only the prose size truncates the completed thought and the
		// reveal timer retypes the rest. A block the user watched whole keeps
		// that shape — only the format changed, the raw text is the same.
		const thinking = [
			"Analyzing the request before answering.",
			"```js",
			"const value = compute(42);",
			"console.log(value);",
			"```",
		].join("\n");
		let proseOnly = true;
		let hideThinking = false;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getHideThinkingBlock: () => hideThinking,
			getProseOnlyThinking: () => proseOnly,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "thinking", thinking }]), false);
		// Reveal the prose-shaped prefix out completely.
		for (let frame = 0; frame < 40; frame++) {
			if (thinkingAt(latestMessage(component), 0) === formatThinkingForDisplay(thinking, true)) break;
			vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
		}
		expect(thinkingAt(latestMessage(component), 0)).toBe(formatThinkingForDisplay(thinking, true));

		// Hide it, then flip the format while it stays hidden.
		hideThinking = true;
		controller.resyncVisibility();
		proseOnly = false;
		controller.resyncVisibility();

		// Show it again: the completed thought must be whole under the raw size.
		hideThinking = false;
		controller.resyncVisibility();
		expect(thinkingAt(latestMessage(component), 0)).toBe(formatThinkingForDisplay(thinking, false));
	});

	it("restores the watched prefix after a raw to prose to raw round trip", async () => {
		// The reveal is part-way through a raw fenced thinking block when the
		// prose mode is switched on: the prose rendering is much shorter, so the
		// block is whole in that layout. Switching back to raw must restore the
		// prefix the user watched in the raw layout — crediting the whole raw
		// block would flash reasoning they never saw to completion.
		const thinking = [
			"Analyzing the request before answering at length.",
			"```js",
			"const value = compute(42);",
			"console.log(value);",
			"```",
		].join("\n");
		let proseOnly = false;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getHideThinkingBlock: () => false,
			getProseOnlyThinking: () => proseOnly,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "thinking", thinking }]), false);
		// Reveal a strict prefix of the raw block.
		for (let frame = 0; frame < 6; frame++) {
			vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
		}
		const revealedBefore = thinkingAt(latestMessage(component), 0);
		expect(revealedBefore.length).toBeGreaterThan(0);
		expect(revealedBefore).not.toBe(formatThinkingForDisplay(thinking, false));

		// Prose on: the shorter rendering is shown whole.
		proseOnly = true;
		controller.resyncVisibility();
		expect(thinkingAt(latestMessage(component), 0)).toBe(formatThinkingForDisplay(thinking, true));

		// Prose off again: the raw prefix the user watched comes back.
		proseOnly = false;
		controller.resyncVisibility();
		expect(thinkingAt(latestMessage(component), 0)).toBe(revealedBefore);
	});

	it("preserves the revealed prefix when a streamed text block becomes hidden thinking", async () => {
		// A provider that streams reasoning as text and then closes the implied
		// thinking replaces the streamed text block with a thinking block at the
		// same index. While thinking is hidden the replacement has no visible
		// units, so the reveal the text had earned must be parked, not discarded:
		// showing thinking again restores the prefix the user watched instead of
		// crediting the whole reasoning block at once.
		const reasoning = "working through the problem step by step. ".repeat(6);
		let hideThinking = true;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getHideThinkingBlock: () => hideThinking,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "text", text: reasoning }]), false);
		// Reveal a strict prefix of the streamed text.
		for (let frame = 0; frame < 3; frame++) {
			vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
		}
		const revealedBefore = textAt(latestMessage(component), 0);
		expect(revealedBefore.length).toBeGreaterThan(0);
		expect(revealedBefore.length).toBeLessThan(reasoning.length);

		// The implied thinking closes: the text block becomes a thinking block
		// while thinking is hidden, so it has no visible units at all.
		controller.setTarget(makeMessage([{ type: "thinking", thinking: reasoning }]), false);
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);

		// Showing thinking restores the watched prefix, not the whole block.
		hideThinking = false;
		controller.resyncVisibility();
		const revealed = thinkingAt(latestMessage(component), 0);
		expect(revealed.length).toBeGreaterThan(0);
		expect(revealed.length).toBeLessThan(reasoning.length);
	});

	it("does not spend the answer's reveal budget on a thinking block revealed past the frontier", async () => {
		// `thinking -> text -> thinking`, reveal still part-way through the text
		// while both thinking blocks are hidden. Showing thinking makes both
		// blocks newly visible; the one AFTER the text is past the reveal
		// frontier, so crediting it whole raises the aggregate budget that
		// buildDisplayMessage spends from the first block — the preceding text
		// then consumes those units and the visible answer jumps forward or
		// completes. Only blocks at or before the frontier may be snapped whole.
		const leading = "reasoning through the problem ".repeat(6);
		const trailing = "double-checking the result ".repeat(6);
		const answer = "the answer that must not jump forward".repeat(3);
		let hideThinking = true;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getHideThinkingBlock: () => hideThinking,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		controller.begin(
			component,
			makeMessage([
				{ type: "thinking", thinking: leading },
				{ type: "text", text: "" },
			]),
			false,
		);
		// Land the answer while the reveal paces it, so the frontier sits inside
		// the text with both thinking blocks still hidden.
		for (let end = 8; end <= answer.length; end += 8) {
			controller.setTarget(
				makeMessage([
					{ type: "thinking", thinking: leading },
					{ type: "text", text: answer.slice(0, end) },
					{ type: "thinking", thinking: trailing },
				]),
				false,
			);
			vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
		}
		const revealedBefore = textAt(latestMessage(component), 1);
		expect(revealedBefore.length).toBeGreaterThan(0);
		expect(revealedBefore.length).toBeLessThan(answer.length);

		// Show thinking: the leading block is before the frontier and renders
		// whole; the trailing one is past it and stays unrevealed, so the answer
		// keeps exactly the units it had.
		hideThinking = false;
		controller.resyncVisibility();
		expect(textAt(latestMessage(component), 1)).toBe(revealedBefore);
		expect(thinkingAt(latestMessage(component), 0)).toBe(formatThinkingForDisplay(leading, true));
		expect(thinkingAt(latestMessage(component), 2)).toBe("");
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

describe("hiding thinking mid-reveal", () => {
	it("clamps the reveal budget at zero when hiding thinking mid-reveal", () => {
		// When the provider has already supplied a later block while smooth reveal
		// is still part-way through an earlier one, hiding thinking makes
		// `remaining` smaller than `before` for the thinking block. Subtracting
		// the whole block makes it negative, and the subsequent text block then
		// contributes a negative `spent` value to `revealed`. The answer text
		// must not be blanked out by the fictitious negative offset.
		const thinking = "reasoning through the problem ".repeat(20);
		const answer = "the answer that must remain visible".repeat(3);
		let hideThinking = false;
		const component = new RecordingComponent();
		const controller = new StreamingRevealController({
			getSmoothStreaming: () => true,
			getHideThinkingBlock: () => hideThinking,
			getProseOnlyThinking: () => true,
		});

		vi.useFakeTimers();
		controller.begin(component, makeMessage([{ type: "thinking", thinking }]), false);
		// Advance a few frames so reveal is partway through the thinking block.
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);

		// Provider supplies the answer while reveal is still inside thinking.
		controller.setTarget(
			makeMessage([
				{ type: "thinking", thinking },
				{ type: "text", text: answer },
			]),
			false,
		);

		// Hide thinking while reveal lags inside the preceding thinking run.
		hideThinking = true;
		controller.resyncVisibility();

		// Advance the timer: the answer should reveal from a clamped
		// (non-negative) offset, not from a fictitious negative one.
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 5);
		const revealedText = textAt(latestMessage(component), 1);
		expect(revealedText.length).toBeGreaterThan(0);

		// The answer must stay visible — a negative offset would blank it out.
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 5);
		expect(textAt(latestMessage(component), 1).length).toBeGreaterThan(0);
	});
});
