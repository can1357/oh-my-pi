import { afterEach, expect, it, vi } from "bun:test";
import { EntryPatchReplay } from "@oh-my-pi/pi-utils/entry-patches";
import type { EntryPatchEntry, SessionEntry } from "@oh-my-pi/pi-wire";
import { repaintPatchedRows, type TranscriptLine } from "../src/lib/entry-patch-rows";
import { decideTranscriptPoll } from "../src/lib/transcript-poll";
import { guestClient, message, userEntry } from "./helpers/Ucollabweb1";

const ERROR = "transcript entry exceeds transcript fetch cap";

afterEach(() => vi.useRealTimers());

function contentRecord(id: string, entryId: string, content: string): EntryPatchEntry {
	return {
		type: "custom",
		customType: "entry_patch",
		id,
		parentId: entryId,
		timestamp: "2026-06-12T00:00:02Z",
		data: { patches: [{ entryId, message: { content } }] },
	};
}

function userContent(entry: SessionEntry | undefined): unknown {
	return entry?.type === "message" ? entry.message.content : undefined;
}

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
	expect(decideTranscriptPoll(terminal, "partial-line", new EntryPatchReplay<TranscriptLine>())).toEqual({
		action: "stop",
		message: ERROR,
	});
});

it("returns null if the host ends the session mid-fetch, so polling can retry from the same cursor", async () => {
	const client = guestClient();
	const pending = client.fetchTranscript("agent-1", 0);
	client.applyFrameForTest({ t: "bye", reason: "host left" });
	const transient = await pending;
	expect(transient).toBeNull();
	expect(decideTranscriptPoll(transient, "partial-line", new EntryPatchReplay<TranscriptLine>())).toEqual({
		action: "retry",
	});
});

it("returns rows and advances the cursor, ignoring headers and carrying split JSONL rows", async () => {
	const client = guestClient();
	const patches = new EntryPatchReplay<TranscriptLine>();
	const first = userEntry("m1", "hi");
	const second = userEntry("m2", "again");
	const split = JSON.stringify(second);
	const carry = split.slice(0, 12);
	const text = `{"type":"session","id":"s1"}\n${JSON.stringify(first)}\n${carry}`;
	const pending = client.fetchTranscript("agent-1", 0);
	client.applyFrameForTest({ t: "transcript", reqId: 1, text, newSize: text.length });
	const rows = await pending;
	expect(rows).toEqual({ kind: "rows", text, newSize: text.length });
	const firstPoll = decideTranscriptPoll(rows, "", patches);
	expect(firstPoll).toEqual({ action: "advance", newSize: text.length, carry, fresh: [first], changed: [] });
	if (firstPoll.action !== "advance") throw new Error("expected cursor to advance");
	const nextText = `${split.slice(carry.length)}\n`;
	const newSize = firstPoll.newSize + nextText.length;
	expect(decideTranscriptPoll({ kind: "rows", text: nextText, newSize }, firstPoll.carry, patches)).toEqual({
		action: "advance",
		newSize,
		carry: "",
		fresh: [second],
		changed: [],
	});
});

// A subagent transcript is read in replies of at most 4 MiB: an elide pass's
// record in a later reply must reach the entry an earlier reply showed.
it("applies a record in a later reply to an entry of an earlier one, and never lists the record", () => {
	const patches = new EntryPatchReplay<TranscriptLine>();
	const first = `${JSON.stringify(userEntry("m1", "heavy tool output"))}\n`;
	const firstDecision = decideTranscriptPoll({ kind: "rows", text: first, newSize: first.length }, "", patches);
	if (firstDecision.action !== "advance") throw new Error("expected the first reply to advance");
	expect(firstDecision.fresh.map(userContent)).toEqual(["heavy tool output"]);

	// Control: the same field written inline in the entry's own line.
	const control = message("m2", { role: "user", content: "[elided]", timestamp: 2 });
	const second = `${JSON.stringify(contentRecord("p1", "m1", "[elided]"))}\n${JSON.stringify(control)}\n`;
	const decision = decideTranscriptPoll(
		{ kind: "rows", text: second, newSize: first.length + second.length },
		"",
		patches,
	);
	if (decision.action !== "advance") throw new Error("expected the second reply to advance");
	// The record is not a row; the entry it changed comes back to be shown again.
	expect(decision.fresh).toEqual([control]);
	expect(decision.changed.map(entry => entry.id)).toEqual(["m1"]);

	const rows = [...repaintPatchedRows(firstDecision.fresh, decision.changed), ...decision.fresh];
	expect(rows.map(entry => entry.id)).toEqual(["m1", "m2"]);
	expect(rows.map(userContent)).toEqual(["[elided]", "[elided]"]);
	// A new object, so the transcript's memoized row paints it again.
	expect(rows[0]).not.toBe(firstDecision.fresh[0]);
});

// A reply that ends between a record and the entry it names (a host read
// out of order, a carried line) must still show the entry patched.
it("holds a record read before its target and applies it when the target arrives", () => {
	const patches = new EntryPatchReplay<TranscriptLine>();
	const first = `${JSON.stringify(contentRecord("p1", "m1", "[elided]"))}\n`;
	const firstDecision = decideTranscriptPoll({ kind: "rows", text: first, newSize: first.length }, "", patches);
	expect(firstDecision).toEqual({ action: "advance", newSize: first.length, carry: "", fresh: [], changed: [] });

	const second = `${JSON.stringify(userEntry("m1", "heavy tool output"))}\n`;
	const decision = decideTranscriptPoll(
		{ kind: "rows", text: second, newSize: first.length + second.length },
		"",
		patches,
	);
	if (decision.action !== "advance") throw new Error("expected the second reply to advance");
	expect(decision.fresh.map(userContent)).toEqual(["[elided]"]);
	expect(decision.changed).toEqual([]);
});
