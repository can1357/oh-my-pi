import { afterEach, expect, it, vi } from "bun:test";
import type {
	AgentSnapshot,
	GuestFrame,
	HostFrame,
	SessionEntry,
	SessionState,
	SubagentProgressPayload,
} from "@oh-my-pi/pi-wire";
import { GuestClient } from "../src/lib/client";
import { COLLAB_PROTO, encodeBase64Url } from "../src/lib/link";
import { CollabSocket } from "../src/lib/socket";
import { assistant, guestClient, message, TIMESTAMP, userEntry } from "./helpers/Ucollabweb1";

type Event = Extract<HostFrame, { t: "event" }>["event"];
const STATE: SessionState = { isStreaming: false, queuedMessageCount: 0, cwd: "/work", participants: [] };
const AGENTS: AgentSnapshot[] = [
	{
		id: "main",
		displayName: "Main",
		kind: "main",
		status: "running",
		hasSessionFile: true,
		createdAt: 1,
		lastActivity: 2,
	},
];
const WELCOME = {
	t: "welcome",
	proto: COLLAB_PROTO,
	state: STATE,
	agents: AGENTS,
	entryCount: 0,
	header: { type: "session", id: "s1", timestamp: TIMESTAMP, cwd: "/work" },
} satisfies HostFrame;
const REJOIN = { t: "error", message: "rejoin to resync", resync: true } as const;
const TOOL = { toolCallId: "tc1", toolName: "bash", args: { command: "ls" } };
const FIRST = userEntry("first");
const SECOND = userEntry("second");
const clients: GuestClient[] = [];

afterEach(() => {
	for (const client of clients.splice(0)) client.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

function guest(live = true, entries: SessionEntry[] = [], formSupport = false) {
	const client = formSupport
		? new GuestClient(`roomroomroom1234#${encodeBase64Url(new Uint8Array(32))}`, "tester", { formSupport: true })
		: guestClient();
	clients.push(client);
	const apply = client.applyFrameForTest.bind(client);
	const snap = () => client.getSnapshot();
	const welcome = (entryCount = 0, readOnly?: boolean) => apply({ ...WELCOME, entryCount, readOnly });
	const chunk = (entries: SessionEntry[], final = true) => apply({ t: "snapshot-chunk", entries, final });
	const event = (event: Event, flush = true) => apply({ t: "event", event }, { flush });
	const entry = (entry: SessionEntry) => apply({ t: "entry", entry });
	if (live) {
		welcome(entries.length);
		if (entries.length) chunk(entries);
	}
	return { client, apply, snap, welcome, chunk, event, entry };
}

function captureSent() {
	const sent: GuestFrame[] = [];
	let socket: CollabSocket | undefined;
	vi.spyOn(CollabSocket.prototype, "send").mockImplementation(function (this: CollabSocket, frame) {
		socket = this;
		sent.push(frame);
	});
	return { sent, open: () => socket!.onOpen!(), hellos: () => sent.filter(frame => frame.t === "hello").length };
}

const textMessage = (text: string) => assistant([{ type: "text", text }]);

it("rejects invalid links and reports a host rejecting hello before welcome", () => {
	expect(() => new GuestClient("not a link", "tester")).toThrow();
	const { apply, snap } = guest(false);
	const message = `protocol mismatch: host speaks v${COLLAB_PROTO}`;
	apply({ t: "error", message });
	expect(snap()).toMatchObject({ phase: "ended", endedReason: message });
});

it("keeps existing entries visible during resync and appends queued live entries after the final chunk", () => {
	const { snap, welcome, chunk, event, entry } = guest(true, [FIRST]);
	expect(snap().readOnly).toBe(false);
	const reply = textMessage("hello");
	const live = message("reply", reply);
	welcome(2, true);
	chunk([FIRST], false);
	event({ type: "message_end", message: reply });
	entry(live);
	expect(snap()).toMatchObject({ entries: [FIRST], loading: { received: 1, total: 2 }, readOnly: true });
	chunk([SECOND]);
	expect(snap()).toMatchObject({
		phase: "live",
		entries: [FIRST, SECOND, live],
		loading: null,
		stream: null,
		streamDone: false,
	});
});

it("retains a form until accepted and reports a rejected replay without queuing it", () => {
	const { client, apply, snap } = guest();
	const request = { reqId: 11, kind: "form" as const, title: "Questions", html: "<form></form>" };
	apply({ t: "ui-request", request });
	client.sendUiResponse(11, { fields: ["draft"] });
	expect(snap().uiRequest).toEqual(request);
	expect(snap().uiFormStatus).toBe("pending");
	apply({ t: "ui-request", request });
	expect(snap().uiFormStatus).toBe("rejected");
	client.sendUiResponse(11, { fields: ["corrected"] });
	expect(snap().uiFormStatus).toBe("pending");
	apply({ t: "ui-request-end", reqId: 11 });
	expect(snap().uiRequest).toBeNull();
	expect(snap().uiFormStatus).toBe("idle");
});

it("advertises forms on open and rejoin while accepting an old welcome and requests", () => {
	const { sent, open } = captureSent();
	const { client, apply, snap, welcome } = guest(true, [], true);
	client.sendAbort();
	open();
	welcome();
	apply({ t: "ui-request", request: { reqId: 10, kind: "editor", title: "Old host", prefill: "draft" } });
	expect(snap().uiRequest?.kind).toBe("editor");
	client.sendUiResponse(10, "answer");
	apply(REJOIN);
	const hellos = sent.filter(frame => frame.t === "hello");
	expect(hellos).toHaveLength(2);
	expect(
		hellos.every(
			frame =>
				frame.t === "hello" && frame.capabilities?.includes("form-v2") && !frame.capabilities?.includes("form"),
		),
	).toBe(true);
	expect(sent).toContainEqual({ t: "ui-response", reqId: 10, value: "answer" });
});

it("does not advertise forms by default on open or rejoin", () => {
	const { sent, open } = captureSent();
	const { client, apply, welcome } = guest();
	client.sendAbort();
	open();
	welcome();
	apply(REJOIN);
	const hellos = sent.filter(frame => frame.t === "hello");
	expect(hellos).toHaveLength(2);
	expect(hellos.every(frame => frame.t === "hello" && !frame.capabilities?.includes("form-v2"))).toBe(true);
});

it("restarts the snapshot timeout on progress and cancels it once the advertised count arrives", () => {
	vi.useFakeTimers();
	const { welcome, chunk, snap } = guest(false);
	welcome(2);
	vi.advanceTimersByTime(29_999);
	chunk([FIRST], false);
	expect(snap()).toMatchObject({ phase: "connecting", entries: [] });
	vi.advanceTimersByTime(29_999);
	expect(snap().phase).toBe("connecting");
	vi.advanceTimersByTime(1);
	expect(snap()).toMatchObject({ phase: "ended", endedReason: "timed out waiting for the host's session snapshot" });

	const complete = guest(false);
	complete.welcome(1);
	complete.chunk([FIRST], false);
	vi.advanceTimersByTime(30_000);
	expect(complete.snap()).toMatchObject({ phase: "live", entries: [FIRST], loading: null });
});

it("synthesizes a missed stream start and keeps the finished ghost until its entry lands", () => {
	const { snap, event, entry } = guest();
	const reply = textMessage("hello");
	event({ type: "message_update", message: textMessage("hel") });
	expect(snap()).toMatchObject({ stream: textMessage("hel"), streamDone: false });
	event({ type: "message_end", message: reply });
	expect(snap()).toMatchObject({ stream: reply, streamDone: true });
	const committed = message("reply", reply);
	entry(committed);
	expect(snap()).toMatchObject({ stream: null, streamDone: false, entries: [committed] });
});

it("tracks tool start/update/end and reconciles dropped events against authoritative state", () => {
	const { snap, apply, event } = guest();
	event({ type: "agent_start" });
	expect(snap().working).toBe(true);
	event({ type: "tool_execution_start", ...TOOL, intent: "Listing" });
	expect(snap().activeTools.get("tc1")).toMatchObject({ toolName: "bash", intent: "Listing" });
	event({ type: "tool_execution_update", ...TOOL, partialResult: "src" });
	expect(snap().activeTools.get("tc1")?.partialResult).toBe("src");
	event({ type: "tool_execution_end", ...TOOL, result: "src" });
	expect(snap().activeTools.size).toBe(0);
	event({ type: "tool_execution_start", ...TOOL });
	apply({ t: "state", state: STATE });
	expect(snap().working).toBe(false);
	expect(snap().activeTools.size).toBe(0);
	apply({ t: "state", state: { ...STATE, isStreaming: true } });
	expect(snap().working).toBe(true);
});

it("publishes streaming updates once per animation frame or early with an immediate frame", () => {
	vi.useFakeTimers();
	const { client, event, apply, snap } = guest();
	let commits = 0;
	client.subscribe(() => commits++);
	const update = (text: string) => event({ type: "message_update", message: textMessage(text) }, false);
	update("a");
	update("ab");
	expect(commits).toBe(0);
	expect(snap().stream).toBeNull();
	vi.advanceTimersByTime(16);
	expect(commits).toBe(1);
	expect(snap().stream).toEqual(textMessage("ab"));
	update("abc");
	apply({ t: "state", state: STATE }, { flush: false });
	expect(commits).toBe(2);
	expect(snap().stream).toEqual(textMessage("abc"));
	vi.advanceTimersByTime(16);
	expect(commits).toBe(2);
});

it("announces the method that ran and ends progress on warnings, skips and cancellation", () => {
	const { event, snap } = guest();
	event({ type: "auto_compaction_start", action: "snapcompact", reason: "overflow" });
	event({
		type: "auto_compaction_end",
		action: "snapcompact",
		aborted: false,
		willRetry: false,
		result: { summary: "Archived", firstKeptEntryId: "a", tokensBefore: 240, details: { method: "remote" } },
		errorMessage: "Freed fewer tokens than expected",
	});
	event({ type: "auto_compaction_end", action: "shake", aborted: false, skipped: true, willRetry: false });
	event({ type: "auto_compaction_end", action: "spotlight", aborted: true, willRetry: false });
	event({ type: "auto_compaction_end", action: "soft", aborted: false, willRetry: false, errorMessage: "Timed out" });
	event({ type: "auto_compaction_end", action: "shake", aborted: false, willRetry: false });
	expect(snap().notices).toMatchObject([
		{ compaction: "running", message: "📸 Snapcompacting (overflow)" },
		{ compaction: "ended", level: "warning", message: "☁️ Server compacted: Freed fewer tokens than expected" },
		{ compaction: "ended", level: "info", message: "🫨 Shake skipped" },
		{ compaction: "ended", level: "info", message: "🔦 Spotlight cancelled" },
		{ compaction: "ended", level: "error", message: "🪶 Soft compaction: Timed out" },
		{ compaction: "ended", level: "info", message: "🫨 Shaken" },
	]);
});

it("uses the current pass's committed marker for an opaque context-full action, never a previous pass's", () => {
	const { event, entry, snap } = guest();
	event({ type: "auto_compaction_start", action: "context-full", reason: "idle" });
	entry({
		type: "custom_message",
		id: "marker",
		parentId: null,
		timestamp: TIMESTAMP,
		customType: "idle-compaction-marker",
		content: "Old label",
		display: true,
		details: { method: "soft", tokensBefore: 90, trigger: "cold-resume" },
	});
	const end = { type: "auto_compaction_end", action: "context-full", aborted: false, willRetry: false } as const;
	event(end);
	expect(snap().notices.at(-1)?.message).toBe("🪶 Soft compacted ❄️");
	event({ type: "auto_compaction_start", action: "context-full", reason: "threshold" });
	event({ ...end, skipped: true });
	expect(snap().notices.at(-1)?.message).toBe("📦 Compaction skipped");
});

it("keeps progress that outruns its agent listing, then prunes it after two unlisted frames", () => {
	const { apply, snap } = guest();
	const payload: SubagentProgressPayload = {
		index: 0,
		agent: "task",
		task: "t",
		progress: {
			id: "Sub1",
			index: 0,
			agent: "task",
			status: "running",
			task: "t",
			recentTools: [],
			recentOutput: [],
			toolCount: 0,
			requests: 0,
			tokens: 0,
			cost: 0,
			durationMs: 0,
		},
	};
	const listed = [...AGENTS, { ...AGENTS[0]!, id: "Sub1", kind: "sub" } satisfies AgentSnapshot];
	apply({ t: "bus", channel: "task:subagent:progress", data: payload });
	apply({ t: "agents", agents: AGENTS });
	expect(snap().progress.get("Sub1")).toEqual(payload);
	apply({ t: "agents", agents: listed });
	const before = snap().progress;
	apply({ t: "agents", agents: AGENTS });
	expect(snap().progress).toBe(before);
	apply({ t: "agents", agents: AGENTS });
	expect(snap().progress.has("Sub1")).toBe(false);
	expect(snap().progress).not.toBe(before);
});

it("surfaces notices for live errors and failed retries before ending on bye", () => {
	const { apply, event, snap } = guest();
	apply({ t: "error", message: "boom" });
	event({ type: "auto_retry_end", success: false, attempt: 3, finalError: "retry failed" });
	expect(snap().notices.map(({ level, message }) => ({ level, message }))).toEqual([
		{ level: "error", message: "boom" },
		{ level: "error", message: "retry failed" },
	]);
	apply({ t: "bye", reason: "host left" });
	expect(snap()).toMatchObject({ phase: "ended", endedReason: "host left" });
});

it("rejoins at most three times, ignoring repeats while awaiting a welcome", () => {
	const { hellos } = captureSent();
	const { apply, snap, welcome } = guest();
	for (let i = 1; i <= 3; i++) {
		apply(REJOIN);
		expect(snap().phase).toBe("reconnecting");
		apply(REJOIN);
		expect(hellos()).toBe(i);
		welcome();
		expect(snap().phase).toBe("live");
	}
	apply(REJOIN);
	expect(hellos()).toBe(3);
	expect(snap()).toMatchObject({ phase: "ended", endedReason: REJOIN.message });
});

it.each(["rejoin", "reconnect"])("repeats hello if a %s welcome never arrives", mode => {
	vi.useFakeTimers();
	const { hellos, open } = captureSent();
	const { client, apply, snap } = guest();
	if (mode === "rejoin") apply(REJOIN);
	else {
		client.sendAbort();
		open();
	}
	expect(hellos()).toBe(1);
	vi.advanceTimersByTime(30_000);
	expect(hellos()).toBe(2);
	expect(snap().phase).toBe("reconnecting");
});

it("repeats hello after a malformed welcome and ignores its snapshot chunks", () => {
	vi.useFakeTimers();
	vi.spyOn(console, "warn").mockImplementation(() => {});
	const { hellos } = captureSent();
	const { apply, welcome, chunk, snap } = guest(true, [FIRST]);
	apply(REJOIN);
	welcome(2);
	chunk([FIRST], false);
	apply({ ...WELCOME, entryCount: 2, agents: undefined } as unknown as HostFrame);
	chunk([FIRST, SECOND]);
	expect(snap().phase).toBe("reconnecting");
	vi.advanceTimersByTime(30_000);
	expect(hellos()).toBe(3);
	welcome(2);
	chunk([FIRST, SECOND]);
	expect(snap()).toMatchObject({ phase: "live", entries: [FIRST, SECOND] });
});

it("queues overlapping host UI requests until the host ends one or the guest answers", () => {
	const { sent } = captureSent();
	const { client, apply, snap } = guest();
	const first = { reqId: 7, kind: "editor", title: "Other", prefill: "draft" } as const;
	const second = { reqId: 8, kind: "select", title: "Continue?", options: ["Yes"] } satisfies Extract<
		HostFrame,
		{ t: "ui-request" }
	>["request"];
	apply({ t: "ui-request", request: first });
	apply({ t: "ui-request", request: second });
	expect(snap().uiRequest).toEqual(first);
	apply({ t: "ui-request-end", reqId: 7 });
	expect(snap().uiRequest).toEqual(second);
	client.sendUiResponse(8, "Yes");
	expect(sent).toEqual([{ t: "ui-response", reqId: 8, value: "Yes" }]);
	expect(snap().uiRequest).toBeNull();
});

it("reuses published entries on non-entry frames but not when a new entry lands", () => {
	const { snap, apply, entry } = guest();
	const before = snap();
	expect(snap()).toBe(before);
	apply({ t: "agents", agents: AGENTS });
	expect(snap()).not.toBe(before);
	expect(snap().agents).not.toBe(before.agents);
	expect(snap().entries).toBe(before.entries);
	entry(FIRST);
	expect(snap().entries).not.toBe(before.entries);
	expect(snap().entries).toEqual([FIRST]);
});

it("includes prompt images in the wire frame and omits an empty list", () => {
	const { sent } = captureSent();
	const { client } = guest();
	const image = { type: "image" as const, data: "iVBORw0K", mimeType: "image/png" };
	client.sendPrompt("what is this?", [image]);
	client.sendPrompt("plain", []);
	expect(sent).toEqual([
		{ t: "prompt", text: "what is this?", images: [image] },
		{ t: "prompt", text: "plain" },
	]);
});
