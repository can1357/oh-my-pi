import { describe, expect, test } from "bun:test";
import { CodexTurnHistory } from "../../src/live/codex-turn-history";
import {
	buildDelegationContextAppend,
	buildLiveSessionPayload,
	buildSessionClose,
	buildSessionContextAppend,
	CONTEXT_CHUNK_BYTES,
	chunkLiveContext,
	parseLiveServerEvent,
} from "../../src/live/protocol";

describe("Codex turn history", () => {
	test("a held early capture keeps its target without incorporating intervening speech", () => {
		const history = new CodexTurnHistory();
		history.observe({ type: "turn.done", turn: { id: "context", role: "assistant", transcript: "There are two." } });
		const target = history.capture("target");
		for (let i = 0; i < 30; i++) {
			history.observe({ type: "turn.done", turn: { id: `other-${i}`, role: "user", transcript: "Unrelated" } });
		}
		history.observe({ type: "turn.created", turn: { id: "target", role: "user", transcript: "Open " } });
		history.observe({ type: "turn.delta", turnId: "target", delta: "the first one" });
		const draft = target.request();
		expect(draft).toContain("Assistant: There are two.");
		expect(draft).toContain("Open the first one");
		expect(draft).not.toContain("Unrelated");
		expect(target.final).toBe(false);
		history.observe({ type: "turn.done", turn: { id: "target", role: "user", transcript: "Open both" } });
		history.observe({ type: "turn.delta", turnId: "target", delta: " stale" });
		const final = target.request();
		expect(final).toContain("Open both");
		expect(final).not.toContain("Open the first one");
		expect(final).not.toContain("stale");
		expect(target.final).toBe(true);
		target.release();
	});

	test("late frames and repeated handoffs cannot reintroduce retired turn IDs", () => {
		const history = new CodexTurnHistory();
		history.observe({
			type: "turn.done",
			turn: { id: "first", role: "user", transcript: "Update the health system." },
		});
		const first = history.capture("first");
		expect(first.request()).toBe("Update the health system.");
		const overlapping = history.capture("first");
		expect(overlapping.request()).toBeUndefined();
		overlapping.release();
		first.release();
		history.observe({ type: "turn.created", turn: { id: "first", role: "user", transcript: "Old request" } });
		history.observe({ type: "turn.delta", turnId: "first", delta: " replayed" });
		history.observe({ type: "turn.done", turn: { id: "first", role: "user", transcript: "Old request replayed" } });
		const replayed = history.capture("first");
		expect(replayed.request()).toBeUndefined();
		replayed.release();
		history.observe({ type: "turn.done", turn: { id: "next", role: "user", transcript: "Now add room walls." } });
		const next = history.capture("next");
		expect(next.request()).toBe("Now add room walls.");
		next.release();
	});

	test("captured prior turns receive late final transcripts by ID without leaking into the next handoff", () => {
		const history = new CodexTurnHistory();
		history.observe({ type: "turn.created", turn: { id: "context", role: "user", transcript: "Draft plan" } });
		const first = history.capture("first");
		history.observe({ type: "turn.done", turn: { id: "next", role: "user", transcript: "A separate task." } });
		const next = history.capture("next");
		history.observe({
			type: "turn.done",
			turn: { id: "context", role: "user", transcript: "Health first, damage detection second." },
		});
		history.observe({ type: "turn.done", turn: { id: "first", role: "user", transcript: "Use that ordering." } });
		expect(first.request()).toContain("Health first, damage detection second.");
		expect(first.request()).not.toContain("Draft plan");
		expect(first.request()).not.toContain("A separate task.");
		expect(next.request()).toBe("A separate task.");
		next.release();
		first.release();
	});

	test.each(["", " \t\n"])("a blank final transcript %j preserves a usable draft", transcript => {
		const history = new CodexTurnHistory();
		history.observe({ type: "turn.created", turn: { id: "request", role: "user", transcript: "" } });
		history.observe({ type: "turn.delta", turnId: "request", delta: "Keep the health system." });
		const captured = history.capture("request");
		history.observe({ type: "turn.done", turn: { id: "request", role: "user", transcript } });
		expect(captured.final).toBe(true);
		expect(captured.request()).toBe("Keep the health system.");
		captured.release();
	});

	test("a genuinely empty user turn does not borrow an earlier request", () => {
		const history = new CodexTurnHistory();
		history.observe({ type: "turn.done", turn: { id: "old", role: "user", transcript: "An unrelated task." } });
		history.observe({ type: "turn.done", turn: { id: "empty", role: "user", transcript: "" } });
		const captured = history.capture("empty");
		expect(captured.request()).toBeUndefined();
		captured.release();
	});
});

describe("Frameless Bidi server events", () => {
	test("parses a client delegation and keeps only input text content", () => {
		const first = { type: "input_text", text: "Inspect the build." } as const;
		const last = { type: "input_text", text: "Repair it." } as const;
		const type = "delegation.created";
		const raw = {
			type,
			item: {
				type: "delegation",
				target: "client",
				id: "delegation-7",
				user_bidi_turn_id: "turn_9",
				content: [first, { type: "output_text", text: "ignored" }, last],
			},
		};
		expect(parseLiveServerEvent(JSON.stringify(raw))).toEqual({
			type,
			item: {
				type: "delegation",
				target: "client",
				id: "delegation-7",
				userBidiTurnId: "turn_9",
				content: [first, last],
			},
		});
	});

	test("accepts a contentless client delegation but rejects malformed content", () => {
		const type = "delegation.created";
		const item = { type: "delegation", target: "client", id: "d", user_bidi_turn_id: "t" };
		expect(parseLiveServerEvent({ type, item })).toEqual({
			type,
			item: { type: "delegation", target: "client", id: "d", userBidiTurnId: "t", content: [] },
		});
		expect(parseLiveServerEvent({ type, item: { ...item, content: "invalid" } })).toBeNull();
	});

	test("retains turn identity and transcript, including legacy completions without an ID", () => {
		const turn = { id: "t", role: "user", transcript: "Inspect" } as const;
		for (const type of ["turn.created", "turn.done"] as const) {
			expect(parseLiveServerEvent({ type, turn: { ...turn, start_ms: 200 } })).toEqual({ type, turn });
		}
		expect(parseLiveServerEvent({ type: "turn.delta", turn_id: "t", delta: " this" })).toEqual({
			type: "turn.delta",
			turnId: "t",
			delta: " this",
		});
		const legacy = { type: "turn.done", turn: { role: "assistant", transcript: "Done" } } as const;
		expect(parseLiveServerEvent(legacy)).toEqual(legacy);
		expect(parseLiveServerEvent({ type: "turn.created", turn: { role: "user", transcript: "Hi" } })).toBeNull();
		expect(parseLiveServerEvent({ type: "turn.delta", delta: "unattributed" })).toBeNull();
	});

	test("parses an output audio delta", () => {
		expect(parseLiveServerEvent('{"type":"output_audio.delta","audio":"AAECAw=="}')).toEqual({
			type: "output_audio.delta",
			audio: "AAECAw==",
		});
	});

	test("extracts top-level and nested error messages", () => {
		expect(parseLiveServerEvent({ type: "error", message: "call expired" })).toEqual({
			type: "error",
			message: "call expired",
		});
		expect(parseLiveServerEvent({ type: "error", error: { message: "media rejected", code: "bad_media" } })).toEqual({
			type: "error",
			message: "media rejected",
		});
	});

	test("classifies unsupported events and rejects malformed known events", () => {
		expect(parseLiveServerEvent({ type: "rate_limits.updated", remaining: 3 })).toEqual({
			type: "unknown",
			wireType: "rate_limits.updated",
		});
		expect(parseLiveServerEvent({ type: "output_audio.delta", audio: 12 })).toBeNull();
		expect(parseLiveServerEvent({ type: "turn.done", turn: { role: "tool", transcript: "no" } })).toBeNull();
		expect(parseLiveServerEvent("not json")).toBeNull();
	});
});

describe("Frameless Bidi client payloads", () => {
	test("builds the exact live call session JSON", () => {
		const payload = buildLiveSessionPayload("Be concise.", "marin");

		expect(JSON.stringify(payload)).toBe(
			'{"model":"gpt-live-1.1-codex","instructions":"Be concise.","audio":{"output":{"voice":"marin"}},"delegation":{"type":"client"}}',
		);
	});

	test("builds the exact delegation context JSON", () => {
		const message = buildDelegationContextAppend("delegation-7", "The tests now pass.", "commentary");

		expect(JSON.stringify(message)).toBe(
			'{"type":"delegation.context.append","delegation_item_id":"delegation-7","channel":"commentary","content":[{"type":"input_text","text":"The tests now pass."}]}',
		);
	});

	test("omits optional channels and builds session close", () => {
		expect(buildDelegationContextAppend("delegation-8", "Done.")).toEqual({
			type: "delegation.context.append",
			delegation_item_id: "delegation-8",
			content: [{ type: "input_text", text: "Done." }],
		});
		expect(buildSessionContextAppend("Still investigating.", "speakable")).toEqual({
			type: "session.context.append",
			channel: "speakable",
			content: [{ type: "input_text", text: "Still investigating." }],
		});
		expect(buildSessionClose()).toEqual({ type: "session.close" });
	});
});

test("context chunks are UTF-8 safe, bounded, and perfectly reassemble", () => {
	const text = `${"a".repeat(497)}🙂${"é漢🙂".repeat(180)}`;
	const chunks = chunkLiveContext(text);
	const encoder = new TextEncoder();

	expect(chunks.length).toBeGreaterThan(1);
	expect(chunks.join("")).toBe(text);
	for (const chunk of chunks) {
		expect(encoder.encode(chunk).byteLength).toBeLessThanOrEqual(CONTEXT_CHUNK_BYTES);
	}
});
