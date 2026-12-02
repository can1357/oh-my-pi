import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { STREAMING_REVEAL_FRAME_MS } from "@oh-my-pi/pi-coding-agent/modes/controllers/streaming-reveal";
import {
	decodeStreamedToolArgs,
	streamingStringKeysForTool,
	ToolArgsRevealController,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/tool-args-reveal";
import { STREAMING_JSON_PARSE_MIN_GROWTH } from "@oh-my-pi/pi-utils";

const id = "call-1";
const json = { rawInput: false, exposeRawPartialJson: false };
const rawJson = { ...json, exposeRawPartialJson: true };
const raw = { rawInput: true, exposeRawPartialJson: true };

function makeController(smooth = true) {
	const frames: Record<string, unknown>[] = [];
	const controller = new ToolArgsRevealController({ getSmoothStreaming: () => smooth });
	const set = (buffer: string, options = json as typeof json & { streamingStringKeys?: readonly string[] }) =>
		controller.setTarget(id, buffer, options);
	const bind = () =>
		controller.bind(id, { updateArgs: (args: unknown) => frames.push(args as Record<string, unknown>) });
	return { controller, frames, set, bind };
}

function partialOf(frame: Record<string, unknown>): string {
	const partial = frame.__partialJson;
	if (typeof partial !== "string") {
		throw new Error("Expected __partialJson string on revealed frame");
	}
	return partial;
}

function drain(frames: number): void {
	for (let i = 0; i < frames; i++) {
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS);
	}
}

describe("tool args reveal", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => {
		vi.useRealTimers();
	});

	it("reveals what already arrived on the first setTarget call", () => {
		const { set } = makeController();
		const target = `{"path":"a.ts","content":"abc"}`;

		const initial = set(target, rawJson);

		// The provider already delivered a complete partialJson chunk; the
		// controller MUST surface its parsed fields and raw prefix immediately —
		// pacing applies only to subsequent growth, never to bytes already in hand.
		expect(initial.path).toBe("a.ts");
		expect(initial.content).toBe("abc");
		expect(partialOf(initial)).toBe(target);
	});

	it("paces growth across successive setTarget calls for raw-prefix renderers", () => {
		const { set, bind, frames } = makeController();
		const content = "line one\\nline two\\nline three of a streamed write payload";
		const target = `{"path":"a.ts","content":"${content}"}`;
		const seed = target.slice(0, 12);

		const initial = set(seed, rawJson);
		// What arrived is exposed immediately, no empty initial frame.
		expect(partialOf(initial)).toBe(seed);
		bind();

		// More bytes arrive later — the controller now paces the new backlog.
		set(target, rawJson);
		drain(100);

		const partials = frames.map(partialOf);
		expect(partials.length).toBeGreaterThan(0);
		expect(partials.at(-1)).toBe(target);
		let previous = seed.length;
		for (const partial of partials) {
			expect(partial.length).toBeGreaterThanOrEqual(previous);
			expect(target.startsWith(partial)).toBe(true);
			previous = partial.length;
		}
	});

	it("throttles JSON re-parses for renderers that do not read raw partial JSON", () => {
		const { set, bind, frames } = makeController();
		const target = `{"path":"a.ts","content":"${"x".repeat(1200)}"}`;
		const seed = target.slice(0, 10);

		// Seed: small initial slice, revealed immediately, sets parsedLen=seed.length.
		const initial = set(seed, json);
		expect(partialOf(initial)).toBe(seed);
		bind();

		// Full payload arrives; the controller paces the new growth.
		set(target, json);
		expect(frames).toHaveLength(0);

		// First paced tick lands inside the small-prefix window
		// (< STREAMING_JSON_PARSE_MIN_GROWTH), so a re-parse is forced and a
		// frame fires.
		drain(1);
		expect(frames).toHaveLength(1);
		const firstPartial = partialOf(frames[0]);

		// The next tick crosses into the throttled window: growth from the last
		// parse hasn't yet hit STREAMING_JSON_PARSE_MIN_GROWTH, so no frame fires.
		drain(1);
		expect(frames).toHaveLength(1);

		drain(3);
		expect(frames.length).toBeGreaterThan(1);
		const secondPartial = partialOf(frames[1]);
		expect(secondPartial.length - firstPartial.length).toBeGreaterThanOrEqual(STREAMING_JSON_PARSE_MIN_GROWTH);
	});

	it("extracts multiple string keys concurrently across throttled JSON parses", () => {
		const { set, bind, frames } = makeController();
		// Two long fields (edit-style `input`, write-style `content`) inside the
		// same JSON. A sub-throttle append must refresh BOTH decoded values on the
		// next reveal frame — proving the extractor generalizes past `content`.
		const initialInput = "y".repeat(STREAMING_JSON_PARSE_MIN_GROWTH + 8);
		const initialContent = "x".repeat(STREAMING_JSON_PARSE_MIN_GROWTH + 16);
		const initial = `{"input":"${initialInput}","content":"${initialContent}`;
		const appendedContent = "tail";
		const next = `${initial}${appendedContent}`;

		const streamingStringKeys = ["input", "content"];
		const renderArgs = set(initial, { ...rawJson, streamingStringKeys });
		expect(renderArgs.input).toBe(initialInput);
		expect(renderArgs.content).toBe(initialContent);
		bind();

		set(next, { ...rawJson, streamingStringKeys });
		drain(20);

		const latest = frames.at(-1);
		expect(latest).toBeDefined();
		expect(latest!.input).toBe(initialInput);
		expect(latest!.content).toBe(`${initialContent}${appendedContent}`);
	});

	it("ignores streaming string keys nested below the top level", () => {
		const { set } = makeController(false);
		const streamingStringKeys = ["content"];

		// Prefix ends inside the nested object: the nested "content" key must
		// NOT be captured and injected as a top-level preview arg.
		const nestedOnly = `{"meta":{"content":"NESTED"`;
		const first = set(nestedOnly, { ...json, streamingStringKeys });
		expect(first.content).toBeUndefined();

		// Growth past the nested object: the real top-level key must be captured.
		const full = `${nestedOnly}"},"content":"real"}`;
		const second = set(full, { ...json, streamingStringKeys });
		expect(second.content).toBe("real");

		// Reverse order: a nested duplicate arriving AFTER the top-level key must
		// not reset/overwrite the captured top-level value. Extractor values are
		// merged over the parsed args, so a depth-blind capture would win here.
		const reversed = `{"content":"real","meta":{"content":"NESTED"}}`;
		const decoded = decodeStreamedToolArgs(reversed, { rawInput: false, streamingStringKeys });
		expect(decoded.content).toBe("real");
		expect(decoded.meta).toEqual({ content: "NESTED" });
	});

	it("decodes the full received buffer, unpaced, when smoothing is disabled", () => {
		const { set, bind, frames } = makeController(false);
		const target = `{"path":"a.ts","content":"abc"}`;

		const renderArgs = set(target, json);
		bind();
		drain(10);

		// Display args come from a fresh decode of the buffer in hand — never a
		// provider-parsed snapshot that may lag the stream — and nothing paces.
		expect(renderArgs).toEqual({ path: "a.ts", content: "abc", __partialJson: target });
		expect(frames).toHaveLength(0);
	});

	it("keeps streamed string fields fresh across sub-throttle growth when smoothing is disabled", () => {
		const { set } = makeController(false);
		const initialContent = "x".repeat(STREAMING_JSON_PARSE_MIN_GROWTH + 24);
		const seed = `{"path":"a.ts","content":"${initialContent}`;
		// Growth below STREAMING_JSON_PARSE_MIN_GROWTH: a throttled re-parse
		// will not fire, so freshness must come from the string extractor.
		const grown = `${seed}tail`;
		const keys = streamingStringKeysForTool("write", false);

		const first = set(seed, { ...json, streamingStringKeys: keys });
		expect(first.content).toBe(initialContent);

		const second = set(grown, { ...json, streamingStringKeys: keys });
		expect(second.content).toBe(`${initialContent}tail`);
		expect(partialOf(second)).toBe(grown);
	});

	it.each(["finish", "flushAll"] as const)("stops pacing after %s", action => {
		const { set, bind, frames, controller } = makeController();
		const target = `{"path":"a.ts","content":"${"x".repeat(500)}"}`;
		set(target.slice(0, 5));
		bind();
		set(target);
		drain(1);
		expect(partialOf(frames.at(-1)!).length).toBeLessThan(target.length);
		if (action === "flushAll") {
			controller.flushAll();
			expect(partialOf(frames.at(-1)!)).toBe(target);
		} else controller.finish(id);
		const count = frames.length;
		drain(10);
		expect(frames).toHaveLength(count);
	});

	it("never splits a surrogate pair at a frame boundary", () => {
		const { set, bind, frames } = makeController();
		const target = `{"content":"${"😀🎉".repeat(40)}"}`;
		const seed = target.slice(0, 12); // before any surrogate

		set(seed, rawJson);
		bind();
		set(target, rawJson);
		drain(100);

		expect(partialOf(frames.at(-1)!)).toBe(target);
		for (const frame of frames) {
			expect(partialOf(frame).isWellFormed()).toBe(true);
		}
	});

	it("exposes custom raw-input streams as { input } without JSON parsing", () => {
		const { set, bind, frames } = makeController();
		const target = "*** Begin Patch\n*** Update File: a.ts\n-old\n+new\n*** End Patch";
		const seed = target.slice(0, 5);

		const initial = set(seed, raw);
		expect(initial.input).toBe(seed);
		expect(partialOf(initial)).toBe(seed);
		bind();
		set(target, raw);
		drain(100);

		expect(frames.length).toBeGreaterThan(0);
		for (const frame of frames) {
			expect(frame.input).toBe(partialOf(frame));
		}
		expect(frames.at(-1)!.input).toBe(target);
		expect(decodeStreamedToolArgs(target, { rawInput: true })).toEqual(frames.at(-1)!);
	});

	describe("live/rebuild display-args identity", () => {
		// Contract: a transcript rebuild mid-stream (theme change, settings edit,
		// focus replay) MUST show exactly what the live preview shows. Both paths
		// decode the same raw buffer; the rebuild one-shot (decodeStreamedToolArgs)
		// and the live reveal (setTarget caught up to the buffer) must agree even
		// when the buffer grew past the last throttled full-JSON parse.
		it("matches for a mid-stream write whose content grew past the last throttled parse", () => {
			const { set, bind, frames } = makeController();
			const keys = streamingStringKeysForTool("write", false);
			const initialContent = `line 1\\nline 2\\n${"x".repeat(STREAMING_JSON_PARSE_MIN_GROWTH)}`;
			const seed = `{"path":"src/a.ts","content":"${initialContent}`;
			// Sub-throttle growth: the provider's own arguments parse has NOT rerun,
			// so a rebuild spreading provider args would still show only
			// initialContent. Includes an escape split across the growth boundary.
			const grown = `${seed}appended\\ntail`;

			// Live path: seed arrives, then grows; drain until the reveal catches up.
			const target = { ...rawJson, streamingStringKeys: keys };
			set(seed, target);
			bind();
			set(grown, target);
			drain(50);
			const live = frames.at(-1);
			expect(live).toBeDefined();
			expect(partialOf(live!)).toBe(grown);

			// Rebuild path: one-shot decode of the same buffer, seeded with the
			// provider's stale parsed arguments (as ui-helpers does).
			const staleProviderArgs = { path: "src/a.ts", content: initialContent };
			const rebuilt = decodeStreamedToolArgs(grown, {
				rawInput: false,
				fullArgs: staleProviderArgs,
				streamingStringKeys: keys,
			});

			expect(rebuilt).toEqual(live!);
			// Both must carry the grown content — decoded escapes included — not
			// the stale pre-throttle value.
			expect(rebuilt.content).toBe(`line 1\nline 2\n${"x".repeat(STREAMING_JSON_PARSE_MIN_GROWTH)}appended\ntail`);
		});

		it("stale provider args never override freshly decoded fields", () => {
			// fullArgs is an under-spread for dialect-projected keys a raw re-parse
			// cannot recover; any key the fresh decode recovers must win.
			const buffer = `{"path":"b.ts","content":"fresh body`;
			const rebuilt = decodeStreamedToolArgs(buffer, {
				rawInput: false,
				fullArgs: { path: "b.ts", content: "stale body", projected: true },
				streamingStringKeys: ["content"],
			});

			expect(rebuilt.content).toBe("fresh body");
			expect(rebuilt.projected).toBe(true);
			expect(rebuilt.path).toBe("b.ts");
		});
	});
});
