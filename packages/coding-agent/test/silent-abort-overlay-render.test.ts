/** Regression: the agent-hub chat transcript must not render SILENT_ABORT_MARKER, or any error line, for a silent abort. */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SILENT_ABORT_MARKER } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { AgentTranscriptViewer } from "../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../src/ui/overlays/panels/agent-transcript-viewer-model";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { mountLayer } from "./helpers/layer-terminal";

const SESSION_ID = "test-session-1";
let tmpDir: string;

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-overlay-test-"));
});

afterEach(() => {
	resetSettingsForTest();
	removeSyncWithRetries(tmpDir);
});

/** Render the hub transcript of a JSONL session holding a user turn and `assistant`, once its first read has landed. */
async function renderTranscript(assistant: Partial<AssistantMessage>): Promise<string> {
	const timestamp = new Date().toISOString();
	const sessionFile = path.join(tmpDir, "session.jsonl");
	const entries = [
		{ type: "session", version: 3, id: SESSION_ID, timestamp },
		{
			type: "message",
			id: "u",
			parentId: null,
			timestamp,
			message: { role: "user", content: "hello", timestamp: Date.now() },
		},
		{
			type: "message",
			id: "a",
			parentId: "u",
			timestamp,
			message: { ...createAssistantMessage(""), content: [], ...assistant },
		},
	];
	fs.writeFileSync(sessionFile, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`);
	const registry = new AgentRegistry();
	registry.register({
		id: SESSION_ID,
		displayName: SESSION_ID,
		kind: "sub",
		parentId: "Main",
		session: null,
		sessionFile,
		status: "parked",
	});
	const observed = [
		{
			id: SESSION_ID,
			kind: "subagent",
			label: "Test Subagent",
			status: "active",
			sessionFile,
			lastUpdate: Date.now(),
		},
	];
	const reads = vi.spyOn(agentTranscriptSource, "readFrom");
	const model = new AgentTranscriptViewerModel({
		transcript: agentTranscriptSource,
		agentId: SESSION_ID,
		registry,
		observers: {
			getSessions: () => observed,
			getSession: () => observed[0],
			onChange: () => () => {},
		} as unknown as SessionObserverRegistry,
		terminalRows: () => 40,
		expandKeys: ["ctrl+o"],
		hubKeys: ["ctrl+s"],
		onClose: () => {},
		onHubClose: () => {},
	});
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 120, rows: 40 });
	await reads.mock.results[0]?.value;
	reads.mockRestore();
	try {
		return viewer.render(120).join("\n");
	} finally {
		viewer.dispose();
		model.dispose();
	}
}

it.each([
	["marker text", { stopReason: "aborted", errorMessage: SILENT_ABORT_MARKER }],
	["error bit", { stopReason: "aborted", errorId: AIError.create(AIError.Flag.SilentAbort) }],
] as const)("renders no error line for a silent abort classified by %s", async (_label, assistant) => {
	const text = await renderTranscript(assistant);
	expect(text).toContain("hello");
	expect(text).not.toContain(SILENT_ABORT_MARKER);
	expect(text).not.toContain("Error:");
});

it("renders a real error with an Error: line", async () => {
	expect(await renderTranscript({ stopReason: "error", errorMessage: "Connection timed out" })).toContain(
		"Error: Connection timed out",
	);
});
