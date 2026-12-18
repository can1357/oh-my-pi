import { describe, expect, test } from "bun:test";
import {
	buildControlResult,
	buildDelegationContextAppend,
	buildLiveSessionPayload,
	buildResponseSpeak,
	buildSessionClose,
	buildSessionContextAppend,
	buildSessionStateUpdate,
	CONTEXT_CHUNK_BYTES,
	chunkLiveContext,
	parseLiveServerEvent,
} from "../../src/live/protocol";

describe("Frameless Bidi server events", () => {
	test("parses a client delegation and keeps only input text content", () => {
		const first = { type: "input_text", text: "Inspect the build." } as const;
		const last = { type: "input_text", text: "Repair it." } as const;
		const item = { type: "delegation", target: "client", id: "delegation-7" } as const;
		const type = "delegation.created";
		const raw = { type, item: { ...item, content: [first, { type: "output_text", text: "ignored" }, last] } };
		expect(parseLiveServerEvent(JSON.stringify(raw))).toEqual({ type, item: { ...item, content: [first, last] } });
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

	test.each(["session.usage.updated", "session.closed"])("validates %s billable seconds", type => {
		const usage = { seconds: 12, active_seconds: 12, paused_seconds: 0 };
		expect(parseLiveServerEvent({ type, usage, context_window: { usage_ratio: 0.3 } })).toEqual({ type, usage });
		expect(parseLiveServerEvent({ type, usage: { seconds: 0, paused_seconds: 0 } })).toEqual({
			type,
			usage: { seconds: 0, paused_seconds: 0 },
		});
		for (const invalid of [
			undefined,
			{},
			{ seconds: "12" },
			{ seconds: -1 },
			{ seconds: 1.5 },
			{ seconds: Infinity },
			{ seconds: 1, active_seconds: null },
			{ seconds: 1, paused_seconds: 0.5 },
		]) {
			expect(parseLiveServerEvent({ type, usage: invalid })).toBeNull();
		}
	});

	test("parses partial transcript events with the turn role only on creation", () => {
		expect(
			parseLiveServerEvent({
				type: "turn.created",
				turn: { id: "t1", end_ms: 2000, role: "user", start_ms: 1800, transcript: " Hey" },
			}),
		).toEqual({ type: "turn.created", turn: { id: "t1", role: "user", transcript: " Hey" } });
		const bare = parseLiveServerEvent({ type: "turn.created", turn: { id: "t2", role: "assistant" } });
		expect(bare).toEqual({ type: "turn.created", turn: { id: "t2", role: "assistant", transcript: "" } });
		expect(parseLiveServerEvent({ type: "turn.delta", delta: " there", turn_id: "t1", start_ms: 1 })).toEqual({
			type: "turn.delta",
			turnId: "t1",
			delta: " there",
		});
		expect(parseLiveServerEvent({ type: "turn.delta", delta: "x" })).toBeNull();
		expect(parseLiveServerEvent({ type: "turn.created", turn: { role: "user", transcript: "x" } })).toBeNull();
		expect(parseLiveServerEvent({ type: "turn.created", turn: { id: "t3", role: "tool" } })).toBeNull();
		expect(
			parseLiveServerEvent({ type: "turn.done", turn: { id: "t1", role: "user", transcript: "Hey there" } }),
		).toEqual({ type: "turn.done", turn: { id: "t1", role: "user", transcript: "Hey there" } });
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

	test("parses Thinker control actions and rejects malformed payloads", () => {
		expect(
			parseLiveServerEvent({ type: "control.requested", call_id: "c1", action: "abort", reason: "user said stop" }),
		).toEqual({
			type: "control.requested",
			call_id: "c1",
			control: { action: "abort", reason: "user said stop" },
		});
		expect(
			parseLiveServerEvent({ type: "control.requested", call_id: "c2", action: "steer", text: "use sqlite" }),
		).toEqual({
			type: "control.requested",
			call_id: "c2",
			control: { action: "steer", text: "use sqlite" },
		});
		expect(parseLiveServerEvent({ type: "control.requested", call_id: "c3", action: "status" })).toEqual({
			type: "control.requested",
			call_id: "c3",
			control: { action: "status" },
		});
		expect(
			parseLiveServerEvent({ type: "control.requested", call_id: "c4", action: "steer", text: "  " }),
		).toBeNull();
		expect(
			parseLiveServerEvent({
				type: "turn.interrupted",
				heard_text: "It is Canberra.",
				full_text: "It is Canberra. More.",
			}),
		).toEqual({
			type: "turn.interrupted",
			heard_text: "It is Canberra.",
			full_text: "It is Canberra. More.",
		});
	});
});

describe("Frameless Bidi client payloads", () => {
	test("builds the exact live call session JSON", () => {
		const payload = buildLiveSessionPayload("Be concise.", { voice: "glimmer" });

		expect(JSON.stringify(payload)).toBe(
			'{"model":"gpt-live-1.1-codex","instructions":"Be concise.","audio":{"output":{"voice":"glimmer"}},"delegation":{"type":"client"}}',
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
		expect(buildSessionStateUpdate("agent: running")).toEqual({
			type: "session.state.update",
			state: "agent: running",
		});
		expect(buildControlResult("c1", "Aborted.")).toEqual({
			type: "control.result",
			call_id: "c1",
			output: "Aborted.",
		});
		expect(buildResponseSpeak("Done.", "d1")).toEqual({
			type: "response.speak",
			text: "Done.",
			delegation_item_id: "d1",
		});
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
