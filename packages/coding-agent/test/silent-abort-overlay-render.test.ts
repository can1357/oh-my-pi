/** The agent-hub chat transcript: no SILENT_ABORT_MARKER or error line for a silent abort, and math in a stored prompt. */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SILENT_ABORT_MARKER } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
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

/** Render the hub transcript of a JSONL session holding the user turn `prompt` and `assistant`. */
function renderTranscript(assistant: Partial<AssistantMessage>, prompt = "hello"): string {
	const timestamp = new Date().toISOString();
	const sessionFile = path.join(tmpDir, "session.jsonl");
	const entries = [
		{ type: "session", version: 3, id: SESSION_ID, timestamp },
		{
			type: "message",
			id: "u",
			parentId: null,
			timestamp,
			message: { role: "user", content: prompt, timestamp: Date.now() },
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
] as const)("renders no error line for a silent abort classified by %s", (_label, assistant) => {
	const text = renderTranscript(assistant);
	expect(text).not.toContain(SILENT_ABORT_MARKER);
	expect(text).not.toContain("Error:");
});

it("renders a real error with an Error: line", () => {
	expect(renderTranscript({ stopReason: "error", errorMessage: "Connection timed out" })).toContain(
		"Error: Connection timed out",
	);
});

it("draws math in a prompt stored as text, and masks a secret beside it", () => {
	const text = stripEscapes(renderTranscript({}, "In $$2026$$ use $$BILLING_Q7KQ4M2XZ9AB$$ now"));
	expect(text).toContain("In 2026 use 🔒 now");
	expect(text).not.toMatch(/BILLING|Q7KQ/);
});
