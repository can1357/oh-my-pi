import { expect, it } from "bun:test";
import type { PanelEvent, RpcSessionInfo } from "../extension/messages";
import type { PanelSnapshot, PanelWorker } from "../extension/panel/session";
import { RpcPanelSession } from "../extension/panel/sessions/rpc";
import { assistant, entry } from "./helpers/Ubrowserrel1";

const INFO: RpcSessionInfo = { sessionKey: "s1", cwd: "/work/site", title: "", startedAt: 0, tabIds: [7] };
const USER = entry("e1", { role: "user", content: "summarize this page", timestamp: 1 });
const MODEL = { id: "m1", name: "Model One", provider: "acme", contextWindow: 200_000 };
const USAGE = { tokens: 1000, contextWindow: 200_000, percent: 0.5 };
const STATE = {
	sessionId: "sess-1",
	sessionName: "demo",
	isStreaming: false,
	queuedMessageCount: 0,
	thinkingLevel: "high",
	model: MODEL,
	contextUsage: USAGE,
	systemPrompt: ["huge"],
	dumpTools: [],
};
const textMessage = (text: string) => assistant([{ type: "text", text }], "stop");

type Sent = { type: string; id?: string } & Record<string, unknown>;

class FakeWorker implements PanelWorker {
	readonly sent: Sent[] = [];
	readonly closed: string[] = [];
	#listeners = new Set<(event: PanelEvent) => void>();
	onSend?: (command: Sent) => void;

	request: PanelWorker["request"] = async (op, fields) => {
		if (op === "rpcSend" && "line" in fields && typeof fields.line === "string") {
			const command: Sent = JSON.parse(fields.line);
			this.sent.push(command);
			this.onSend?.(command);
		}
		if (op === "rpcClose" && "sessionKey" in fields) this.closed.push(String(fields.sessionKey));
		return undefined as never;
	};

	onEvent(listener: (event: PanelEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	emit(event: PanelEvent): void {
		for (const listener of this.#listeners) listener(event);
	}

	line(type: string, fields = {}, sessionKey = INFO.sessionKey): void {
		this.emit({ event: "rpcLine", sessionKey, line: JSON.stringify({ type, ...fields }) });
	}

	last(type: string): Sent {
		const command = this.sent.findLast(command => command.type === type);
		if (!command) throw new Error(`no ${type} command sent`);
		return command;
	}

	respond(command: string, data?: unknown): void {
		this.line("response", { id: this.last(command).id, command, success: true, data });
	}
}

function open() {
	const worker = new FakeWorker();
	const session = new RpcPanelSession(worker, INFO);
	return { worker, session, snap: () => session.getSnapshot() };
}

function until(session: RpcPanelSession, check: (snapshot: PanelSnapshot) => boolean): Promise<void> {
	if (check(session.getSnapshot())) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	const unsubscribe = session.subscribe(() => {
		if (!check(session.getSnapshot())) return;
		unsubscribe();
		resolve();
	});
	return promise;
}

async function attached(fixture = open()) {
	const { worker, session } = fixture;
	worker.respond("get_state", STATE);
	// A non-rendered entry still moves the cursor.
	worker.respond("get_entries", { entries: [USER, { type: "label", id: "e2", parentId: "e1" }], leafId: "e2" });
	await until(session, snapshot => snapshot.phase === "live");
	return fixture;
}

it("rebuilds the header, state and committed transcript after attaching", async () => {
	const fixture = open();
	expect(fixture.snap().phase).toBe("connecting");
	expect(fixture.worker.last("get_entries").since).toBeUndefined();
	expect(fixture.worker.last("set_subagent_subscription").level).toBe("progress");
	const { session, snap } = await attached(fixture);
	expect(snap().entries).toEqual([USER]);
	expect(snap().header).toMatchObject({ type: "session", id: "sess-1", title: "demo", cwd: "/work/site" });
	const state = snap().state;
	expect(state).toMatchObject({ model: MODEL, thinkingLevel: "high", contextUsage: USAGE });
	expect(state).not.toHaveProperty("systemPrompt");
	expect(state).not.toHaveProperty("dumpTools");
	expect(session.title).toBe("demo");
});

it("batches streamed updates, then replaces the final ghost with the committed row", async () => {
	const { worker, session, snap } = await attached();
	worker.line("agent_start");
	expect(snap().working).toBe(true);
	const messageId = "msg-1";
	worker.line("message_start", { messageId, message: textMessage("") });
	const initial = snap().stream;
	const update = { messageId, assistantMessageEvent: { type: "text_delta" } };
	for (const text of ["Hel", "Hello"]) worker.line("message_update", { ...update, message: textMessage(text) });
	expect(snap().stream).toBe(initial);
	await until(session, snapshot => snapshot.stream !== initial);
	expect(snap()).toMatchObject({ stream: textMessage("Hello"), streamDone: false });

	const message = textMessage("Hello there");
	worker.line("message_end", { messageId, message });
	expect(snap()).toMatchObject({ stream: message, streamDone: true });
	expect(worker.last("get_entries").since).toBe("e2");
	const committed = entry("e3", message, "e2");
	worker.respond("get_entries", { entries: [committed], leafId: "e3" });
	await until(session, snapshot => snapshot.entries.length === 2);
	expect(snap()).toMatchObject({ entries: [USER, committed], stream: null });

	worker.line("agent_end", { messages: [], isTerminal: false, yielded: false });
	expect(snap().working).toBe(true);
	worker.line("agent_end", { messages: [], isTerminal: true, yielded: true });
	expect(snap()).toMatchObject({ working: false, state: { isStreaming: false } });
});

it("publishes a tool's partial result without losing its original intent, then clears it", async () => {
	const { worker, session, snap } = await attached();
	const tool = { toolCallId: "t1", toolName: "browser", args: { op: "click" } };
	const partialResult = { content: [{ type: "text", text: "half" }] };
	worker.line("tool_execution_start", { ...tool, intent: "Clicking" });
	worker.line("tool_execution_update", { ...tool, partialResult });
	await until(session, snapshot => snapshot.activeTools.get("t1")?.partialResult !== undefined);
	expect(snap().activeTools.get("t1")).toMatchObject({ ...tool, intent: "Clicking", partialResult });
	worker.line("tool_execution_end", { ...tool, result: {} });
	expect(snap().activeTools.size).toBe(0);
});

it("ignores other sessions and coalesces refreshes while one fetch is in flight", async () => {
	const { worker, snap } = await attached();
	worker.line("agent_start", {}, "other");
	expect(snap().working).toBe(false);
	const fetchCount = () => worker.sent.filter(command => command.type === "get_entries").length;
	const before = fetchCount();
	for (let i = 0; i < 2; i++) worker.line("message_end", { message: USER.message });
	expect(fetchCount()).toBe(before + 1);

	const second = Promise.withResolvers<void>();
	worker.onSend = command => {
		if (command.type === "get_entries") second.resolve();
	};
	worker.respond("get_entries", { entries: [{ type: "label", id: "e3", parentId: "e2" }], leafId: "e3" });
	await second.promise;
	expect(worker.last("get_entries").since).toBe("e3");
});

// The panel keeps the entries of earlier reads: an elide pass's record that a later read returns must reach
// them, or the panel shows the text the pass removed for the life of the view. That read's own entries already
// carry its records, which may predate a later rewrite of the entry (docs/rpc.md).
it("sets the fields a later read's record names on the entries of earlier reads, and not on that read's", async () => {
	const { worker, session, snap } = await attached();
	worker.line("message_end", { messageId: "msg-1", message: textMessage("current reply") });
	expect(worker.last("get_entries").since).toBe("e2");
	const reply = entry("e3", textMessage("current reply"), "e2");
	const record = (id: string, entryId: string, content: unknown) => ({
		type: "custom",
		customType: "entry_patch",
		id,
		parentId: "e3",
		timestamp: "2026-11-20T10:00:06Z",
		data: { patches: [{ entryId, message: { content } }] },
	});
	worker.respond("get_entries", {
		entries: [
			reply,
			record("p1", "e1", "[elided prompt]"),
			record("p2", "e3", [{ type: "text", text: "older reply" }]),
		],
		leafId: "p2",
	});
	await until(session, snapshot => snapshot.entries.length === 2);
	expect(snap().entries).toEqual([entry("e1", { role: "user", content: "[elided prompt]", timestamp: 1 }), reply]);
});

it("steers with image attachments and restores the queue only after stop is acknowledged", async () => {
	const { worker, session, snap } = await attached();
	const image = { type: "image" as const, data: "iVBORw0K", mimeType: "image/png" };
	session.prompt("what is this?", [image]);
	expect(worker.last("prompt")).toMatchObject({
		message: "what is this?",
		images: [image],
		streamingBehavior: "steer",
	});

	const stop = session.abort();
	expect(snap().state?.isAborting).toBe(true);
	worker.respond("abort_and_restore_queue", {
		steering: [{ text: "fix the header" }],
		followUp: [{ text: "then deploy", images: [image] }],
	});
	expect(await stop).toEqual([
		{ text: "fix the header", images: [] },
		{ text: "then deploy", images: [image] },
	]);
	expect(snap().state?.isAborting).toBeUndefined();
});

it("queues RPC dialogs, encodes answers by type, and handles withdrawn or unsupported forms", async () => {
	const { worker, session, snap } = await attached();
	const ask = (id: string, method: string, fields: object) =>
		worker.line("extension_ui_request", { id, method, ...fields });
	ask("ui-1", "select", { title: "Pick one", options: ["A", "B"], optionDetails: [{}, { description: "second" }] });
	ask("ui-2", "confirm", { title: "Proceed?", message: "It changes files" });
	expect(snap().uiRequest).toMatchObject({ kind: "select", options: ["A", { label: "B", description: "second" }] });
	session.answer(snap().uiRequest!.reqId, "B");
	expect(snap().uiRequest).toMatchObject({ kind: "select", helpText: "It changes files", options: ["Yes", "No"] });
	session.answer(snap().uiRequest!.reqId, "Yes");
	expect(snap().uiRequest).toBeNull();
	expect(worker.sent.filter(command => command.type === "extension_ui_response")).toEqual([
		{ type: "extension_ui_response", id: "ui-1", value: "B" },
		{ type: "extension_ui_response", id: "ui-2", confirmed: true },
	]);

	ask("ui-3", "editor", { title: "Edit", prefill: "x" });
	expect(snap().uiRequest).toMatchObject({ kind: "editor", prefill: "x" });
	ask("ui-4", "cancel", { targetId: "ui-3" });
	expect(snap().uiRequest).toBeNull();
	ask("ui-5", "form", { html: "<form></form>" });
	expect(snap().uiRequest).toBeNull();
	expect(worker.last("extension_ui_response")).toEqual({ type: "extension_ui_response", id: "ui-5", cancelled: true });
});

it("lists models and refreshes the displayed selection after switching", async () => {
	const { worker, session, snap } = await attached();
	const selection = { id: "m2", provider: "acme", name: "Model Two" };
	const models = session.listModels();
	worker.respond("get_available_models", { models: [{ ...selection, contextWindow: null }] });
	expect(await models).toEqual([selection]);

	const switched = session.setModel(selection);
	expect(worker.last("set_model")).toMatchObject({ provider: "acme", modelId: "m2" });
	worker.respond("set_model", {});
	await switched;
	worker.respond("get_state", { ...STATE, model: { ...selection, contextWindow: 200_000 } });
	await until(session, snapshot => snapshot.state?.model?.id === "m2");
	expect(snap().state?.model).toMatchObject(selection);
});

it("publishes the start and end of auto-compaction", async () => {
	const { worker, snap } = await attached();
	worker.line("auto_compaction_start", { reason: "threshold", action: "context-full" });
	worker.line("auto_compaction_end", { action: "context-full", aborted: false, willRetry: false });
	const notices = snap().notices.map(notice => notice.message);
	expect(notices).toEqual(["compacting context (threshold)", "context compacted"]);
});

it("detaches without publishing more snapshots or stopping the process", async () => {
	const { worker, session, snap } = await attached();
	let published = 0;
	session.subscribe(() => published++);
	const models = session.listModels();
	const sent = worker.sent.length;
	session.detach();
	await expect(models).rejects.toThrow("the panel left this session");

	const before = snap();
	worker.line("agent_start");
	expect(snap()).toBe(before);
	expect(published).toBe(0);
	expect(worker.closed).toEqual([]);
	expect(worker.sent).toHaveLength(sent);
});

it("ends on process exit, rejecting pending and future calls with the host error", async () => {
	const { worker, session, snap } = await attached();
	const models = session.listModels();
	const exited = { code: 1, stderr: "boom\nfatal: no provider\n" };
	worker.emit({ event: "rpcSessions", sessions: [{ ...INFO, exited }] });
	expect(snap()).toMatchObject({ phase: "ended", working: false });
	expect(snap().endedReason).toBe("omp exited with code 1: boom\nfatal: no provider");
	await expect(models).rejects.toThrow("omp exited with code 1");
	await expect(session.abort()).rejects.toThrow("omp exited");
	session.close();
	expect(worker.closed).toEqual(["s1"]);
});
