import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { installLazyShellTraces } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import { RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import { toWireData } from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { getBlobsDir, isRecord, setAgentDir } from "@oh-my-pi/pi-utils";
import type { ShellTrace } from "@oh-my-pi/pi-wire";
import { useTempAgentDir } from "../helpers/session-dirs-3";
import { makeAssistantMessage } from "../session-manager/helpers";

const trace: ShellTrace = { v: 1, seq: 1, t_ns: 0, script: `echo ${"x".repeat(4096)}`, units: [] };

function traceOf(entries: readonly FileEntry[]): unknown {
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "toolResult" && isRecord(entry.message.details)) {
			return entry.message.details.trace;
		}
	}
}

const dirs = useTempAgentDir("omp-mirror-shell-trace-");

afterEach(() => vi.restoreAllMocks());

it("sends an unread shell trace across the worker mirror as its ref, and the receiver reads it", async () => {
	const session = SessionManager.create(dirs.cwd);
	session.appendMessage({ role: "user", content: "run it", timestamp: 1 });
	session.appendMessage(makeAssistantMessage());
	session.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "ok" }],
		details: { trace },
		isError: false,
		timestamp: 2,
	});
	await session.flush();
	await session.close();
	const resumed = await SessionManager.open(session.getSessionFile()!);
	try {
		const reads = vi.spyOn(BlobStore.prototype, "getPackedSync");
		const sent = structuredClone(toWireData(resumed.getEntries()));
		expect(reads).not.toHaveBeenCalled();
		expect(String(traceOf(sent))).toStartWith("blobpack:");
		installLazyShellTraces(sent, new BlobStore(getBlobsDir()));
		expect(traceOf(sent)).toEqual(trace);
	} finally {
		await resumed.close();
	}
});

it("reads the traces of the messages a worker mirror opens with", () => {
	const store = new BlobStore(getBlobsDir());
	const ref = store.putPackedSync(Buffer.from(JSON.stringify(trace)))!;
	const message = {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "ok" }],
		details: { trace: ref },
		isError: false,
		timestamp: 2,
	};
	const remote = new RemoteAgentSession({
		key: "remote-1",
		home: "home-1" as never,
		agentId: "agent-1",
		state: { isStreaming: false, runStartedAt: undefined, pendingToolCalls: [], thinkingLevel: "off" } as never,
		messages: [message as never],
		host: undefined,
	});
	const opened = remote.messages[0] as { details: { trace: unknown } };
	expect(opened.details.trace).toEqual(trace);
});

it("reads a mirror's traces from the blob store of the current agent dir", () => {
	const init = {
		key: "remote-1",
		home: "home-1" as never,
		agentId: "agent-1",
		state: { isStreaming: false, runStartedAt: undefined, pendingToolCalls: [], thinkingLevel: "off" } as never,
		host: undefined,
	};
	// A mirror opened before the agent dir changes binds the shared store to the earlier dir.
	new RemoteAgentSession({ ...init, messages: [] });
	setAgentDir(path.join(dirs.dir, "other-agent"));
	const ref = new BlobStore(getBlobsDir()).putPackedSync(Buffer.from(JSON.stringify(trace)))!;
	const message = { role: "toolResult", toolCallId: "c", toolName: "bash", content: [], details: { trace: ref } };
	const remote = new RemoteAgentSession({ ...init, messages: [message as never] });
	expect((remote.messages[0] as { details: { trace: unknown } }).details.trace).toEqual(trace);
});
