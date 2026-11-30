import { afterEach, expect, it, vi } from "bun:test";
import { decideTranscriptPoll } from "../src/lib/transcript-poll";
import { guestClient, userEntry } from "./helpers/Ucollabweb1";

const ERROR = "transcript entry exceeds transcript fetch cap";

afterEach(() => vi.useRealTimers());

it("discards replies to expired transcript requests and surfaces a subsequent terminal error", async () => {
	vi.useFakeTimers();
	const client = guestClient();
	const first = client.fetchTranscript("agent-1", 128);
	vi.advanceTimersByTime(10_000);
	expect(await first).toBeNull();
	const second = client.fetchTranscript("agent-1", 128);
	client.applyFrameForTest({ t: "transcript", reqId: 1, text: "late", newSize: 132 });
	client.applyFrameForTest({ t: "transcript", reqId: 2, text: "", newSize: 128, error: ERROR });
	const terminal = await second;
	expect(terminal).toEqual({ kind: "error", message: ERROR });
	expect(decideTranscriptPoll(terminal, "partial-line")).toEqual({ action: "stop", message: ERROR });
});

it("returns null if the host ends the session mid-fetch, so polling can retry from the same cursor", async () => {
	const client = guestClient();
	const pending = client.fetchTranscript("agent-1", 0);
	client.applyFrameForTest({ t: "bye", reason: "host left" });
	const transient = await pending;
	expect(transient).toBeNull();
	expect(decideTranscriptPoll(transient, "partial-line")).toEqual({ action: "retry" });
});

it("returns rows and advances the cursor, ignoring headers and carrying split JSONL rows", async () => {
	const client = guestClient();
	const first = userEntry("m1", "hi");
	const second = userEntry("m2", "again");
	const split = JSON.stringify(second);
	const carry = split.slice(0, 12);
	const text = `{"type":"session","id":"s1"}\n${JSON.stringify(first)}\n${carry}`;
	const pending = client.fetchTranscript("agent-1", 0);
	client.applyFrameForTest({ t: "transcript", reqId: 1, text, newSize: text.length });
	const rows = await pending;
	expect(rows).toEqual({ kind: "rows", text, newSize: text.length });
	const firstPoll = decideTranscriptPoll(rows, "");
	expect(firstPoll).toEqual({ action: "advance", newSize: text.length, carry, fresh: [first] });
	if (firstPoll.action !== "advance") throw new Error("expected cursor to advance");
	const nextText = `${split.slice(carry.length)}\n`;
	const newSize = firstPoll.newSize + nextText.length;
	expect(decideTranscriptPoll({ kind: "rows", text: nextText, newSize }, firstPoll.carry)).toEqual({
		action: "advance",
		newSize,
		carry: "",
		fresh: [second],
	});
});
