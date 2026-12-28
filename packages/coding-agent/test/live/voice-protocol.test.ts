import { afterEach, describe, expect, test, vi } from "bun:test";
import { buildSessionContextAppend, type LiveServerEvent } from "@oh-my-pi/pi-coding-agent/live/protocol";
import {
	buildVoiceSession,
	grokVoice,
	opusPacketMs,
	VoiceCallAdapter,
	type VoiceClientEvent,
} from "@oh-my-pi/pi-coding-agent/live/voice-protocol";

/** A 10 ms Opus packet, as the server sends them (configuration 26, one frame). */
const PACKET = Buffer.from([0b1101_0000, 1, 2]).toString("base64");

/** An adapter on a recorded socket and a speaker whose queue the test sets. */
function call() {
	const sent: VoiceClientEvent[] = [];
	const events: LiveServerEvent[] = [];
	const speaker = { queuedMs: 0, played: 0 };
	const adapter = new VoiceCallAdapter({
		send: event => void sent.push(event),
		play: packet => {
			speaker.played += 1;
			speaker.queuedMs += opusPacketMs(packet);
		},
		clear: () => {
			const dropped = speaker.queuedMs;
			speaker.queuedMs = 0;
			return dropped;
		},
		queuedMs: () => speaker.queuedMs,
		emit: event => void events.push(event),
	});
	const receive = (event: object): void => adapter.receive(JSON.stringify(event));
	/** One answer of `packets` × 10 ms saying `text`. */
	const speak = (item: string, text: string, packets: number): void => {
		receive({ type: "response.created" });
		receive({ type: "response.output_audio_transcript.delta", item_id: item, delta: text });
		for (let index = 0; index < packets; index++) {
			receive({ type: "response.output_audio.delta", item_id: item, delta: PACKET });
		}
		receive({ type: "response.output_audio_transcript.done", item_id: item, transcript: text });
	};
	return { adapter, sent, events, speaker, receive, speak };
}

const relayed = (text: string): VoiceClientEvent[] => [
	{
		type: "conversation.item.create",
		item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
	},
	{ type: "response.create" },
];

describe("voice call adapter", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	test("an answer's turn ends when the speaker has played it, not when it arrived", () => {
		vi.useFakeTimers();
		const { events, speaker, receive, speak, adapter } = call();
		speak("a1", "It passed.", 100);
		receive({ type: "response.done", usage: { billable_audio_seconds: 3 } });
		expect(events).toContainEqual({ type: "session.usage.updated", usage: { seconds: 3 } });
		vi.advanceTimersByTime(500);
		expect(events.some(event => event.type === "turn.done")).toBe(false);
		speaker.queuedMs = 0;
		vi.advanceTimersByTime(100);
		expect(events.at(-1)).toEqual({ type: "turn.done", turn: { role: "assistant", transcript: "It passed." } });
		adapter.dispose();
	});

	test("speaking over an answer silences it and tells both sides what was heard", () => {
		const { sent, events, speaker, receive, speak } = call();
		speak("a1", "one two three four five six seven eight", 100);
		speaker.queuedMs = 750;
		receive({ type: "input_audio_buffer.speech_started" });
		expect(speaker.queuedMs).toBe(0);
		expect(events.at(-1)).toEqual({
			type: "turn.interrupted",
			heard_text: "one two th",
			full_text: "one two three four five six seven eight",
		});
		expect(sent).toEqual([
			{ type: "conversation.item.truncate", item_id: "a1", content_index: 0, audio_end_ms: 250 },
		]);
		// The cancelled answer's last packets were already on their way.
		const played = speaker.played;
		receive({ type: "response.output_audio.delta", item_id: "a1", delta: PACKET });
		receive({ type: "response.done" });
		expect(speaker.played).toBe(played);
		expect(events.filter(event => event.type === "turn.interrupted")).toHaveLength(1);
	});

	test("of two queued answers, an interruption keeps the one already heard", () => {
		const { events, speaker, receive, speak } = call();
		speak("a1", "First.", 10);
		speak("a2", "Second.", 10);
		speaker.queuedMs = 100;
		receive({ type: "response.done" });
		receive({ type: "input_audio_buffer.speech_started" });
		expect(events.filter(event => event.type === "turn.done" || event.type === "turn.interrupted")).toEqual([
			{ type: "turn.done", turn: { role: "assistant", transcript: "First." } },
			{ type: "turn.interrupted", heard_text: "", full_text: "Second." },
		]);
	});

	test("a tool call becomes a delegation, acknowledged aloud only when the voice said nothing itself", () => {
		const delegate = { type: "response.function_call_arguments.done", name: "delegate", call_id: "c1" };
		const silent = call();
		silent.receive({ type: "response.created" });
		silent.receive({ ...delegate, arguments: '{"request":"Run the tests."}' });
		silent.receive({ type: "response.done" });
		expect(silent.events).toEqual([
			{
				type: "delegation.created",
				item: {
					type: "delegation",
					target: "client",
					id: "c1",
					content: [{ type: "input_text", text: "Run the tests." }],
				},
			},
		]);
		expect(silent.sent.map(event => event.type)).toEqual(["conversation.item.create", "response.create"]);

		const spoken = call();
		spoken.speak("a1", "On it.", 5);
		spoken.receive({ ...delegate, arguments: '{"request":"Run the tests."}' });
		spoken.receive({ type: "response.done" });
		expect(spoken.sent.map(event => event.type)).toEqual(["conversation.item.create"]);
		spoken.adapter.dispose();

		const malformed = call();
		malformed.receive({ type: "response.created" });
		malformed.receive({ ...delegate, arguments: "{" });
		expect(malformed.events).toEqual([]);
		expect(malformed.sent).toHaveLength(1);
	});

	test("updates wait until nobody speaks, then go out as one message", () => {
		const { adapter, sent, receive } = call();
		receive({ type: "input_audio_buffer.speech_started" });
		adapter.send(buildSessionContextAppend("The build finished."));
		receive({ type: "input_audio_buffer.speech_stopped" });
		adapter.send(buildSessionContextAppend("The tests passed."));
		receive({ type: "response.created" });
		expect(sent).toEqual([]);
		receive({ type: "response.done" });
		expect(sent).toEqual(relayed("The build finished.\n\nThe tests passed."));
		// The voice is answering now: the next one waits again.
		adapter.send(buildSessionContextAppend("Deployed."));
		expect(sent).toHaveLength(2);
		receive({ type: "response.created" });
		receive({ type: "response.done" });
		expect(sent.slice(2)).toEqual(relayed("Deployed."));
	});

	test("noise the server never answers does not hold updates back for good", () => {
		vi.useFakeTimers();
		const { adapter, sent, receive } = call();
		receive({ type: "input_audio_buffer.speech_started" });
		receive({ type: "input_audio_buffer.speech_stopped" });
		adapter.send(buildSessionContextAppend("The build finished."));
		expect(sent).toEqual([]);
		vi.advanceTimersByTime(3_000);
		expect(sent).toEqual(relayed("The build finished."));
	});

	test("a refused event leaves the call running and explains a close that follows", () => {
		const { adapter, events, receive } = call();
		receive({ type: "error", error: { code: "plan_limit", message: "The 5h limit is used up." } });
		expect(events).toEqual([]);
		expect(adapter.lastError).toContain("The 5h limit is used up.");
	});
});

describe("voice session", () => {
	test("earlier conversation goes into the instructions, where it is not billed", () => {
		const event = buildVoiceSession("Be brief.", {
			voice: "eve",
			initialItems: [
				{ type: "message", role: "user", content: [{ type: "input_text", text: "Fix the <login> bug" }] },
				{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixed & tested." }] },
			],
		});
		if (event.type !== "session.update") throw new Error(event.type);
		expect(event.session.instructions).toStartWith("Be brief.");
		expect(event.session.instructions).toContain("User: Fix the <login> bug");
		expect(event.session.instructions).toContain("You: Fixed & tested.");
		const fresh = buildVoiceSession("Be brief.", { voice: "eve" });
		if (fresh.type !== "session.update") throw new Error(fresh.type);
		expect(fresh.session.instructions).not.toContain("before this call");
	});

	test("a voice Grok lacks falls back to the default", () => {
		expect(grokVoice(" Orion ")).toBe("orion");
		expect(grokVoice("marin")).toBe("eve");
		expect(grokVoice(undefined)).toBe("eve");
	});

	test("Opus packet durations follow the configuration and the frame count", () => {
		const packet = (config: number, code: number, count = 0): Uint8Array =>
			Uint8Array.of((config << 3) | code, count);
		expect([packet(3, 0), packet(13, 1), packet(16, 0), packet(26, 0), packet(31, 3, 3)].map(opusPacketMs)).toEqual([
			60, 40, 2.5, 10, 60,
		]);
		expect(opusPacketMs(new Uint8Array())).toBe(0);
	});
});
