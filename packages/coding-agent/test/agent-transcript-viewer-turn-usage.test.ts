/** The Agent Hub transcript viewer keeps a stream rule's (TTSR) rewound reply in its turn's usage line, as the main transcript does. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { AgentTranscriptViewer } from "../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../src/ui/overlays/panels/agent-transcript-viewer-model";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { mountLayer } from "./helpers/layer-terminal";

const AGENT_ID = "Main/worker";
const AT = Date.UTC(2026, 0, 2, 3, 4, 5);
const timestamp = new Date(AT).toISOString();

let dir: string;
let sessionFile: string;
let entryCount: number;
let cleanups: (() => void)[];

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-viewer-usage-"));
	sessionFile = path.join(dir, "session.jsonl");
	entryCount = 0;
	cleanups = [];
	fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "worker", timestamp })}\n`);
});

afterEach(() => {
	for (const cleanup of cleanups) cleanup();
	resetSettingsForTest();
	removeSyncWithRetries(dir);
});

/** Append `entries` to the transcript, each following the last. */
function save(...entries: object[]): void {
	for (const entry of entries) {
		const parentId = entryCount === 0 ? null : `e${entryCount}`;
		const line = { id: `e${++entryCount}`, parentId, timestamp, ...entry };
		fs.appendFileSync(sessionFile, `${JSON.stringify(line)}\n`);
	}
}

const prompt = (content: string) => ({ type: "message", message: { role: "user", content, timestamp: AT } });

function reply(text: string, stopReason: AssistantMessage["stopReason"], input: number) {
	const message = createAssistantMessage(text);
	const usage = { ...message.usage, input, output: 10, totalTokens: input + 10 };
	return { type: "message", message: { ...message, stopReason, usage, timestamp: AT } };
}

const hidden = (customType: string, extra: object) => ({
	type: "custom_message",
	customType,
	content: "",
	display: false,
	attribution: "agent",
	...extra,
});
const reminder = hidden("ttsr-injection", { details: { rules: ["r"], matched: ["m"] } });
const deferredNotice = hidden("ttsr-injection", { details: { rules: ["r"], matched: ["m"], deliveryId: 1 } });
const cancelled = hidden("ttsr-rewind-cancelled", { excludeFromContext: true });

/** Open the viewer on the transcript; `read` polls the file and returns each reply or usage line painted, in order. */
function openViewer(): { read(): string[] } {
	const registry = new AgentRegistry();
	registry.register({
		id: AGENT_ID,
		displayName: AGENT_ID,
		kind: "sub",
		parentId: "Main",
		session: null,
		sessionFile,
		status: "parked",
	});
	const model = new AgentTranscriptViewerModel({
		transcript: agentTranscriptSource,
		agentId: AGENT_ID,
		registry,
		terminalRows: () => 60,
		expandKeys: ["ctrl+o"],
		hubKeys: ["ctrl+s"],
		onClose: () => {},
		onHubClose: () => {},
		pollMs: 3_600_000,
	});
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 120, rows: 60 });
	cleanups.push(() => {
		viewer.dispose();
		model.dispose();
	});
	return {
		read: () => {
			model.poll();
			return Array.from(viewer.text().matchAll(/draft reply|final reply|\S+ tok this turn/g), match => match[0]);
		},
	};
}

describe("transcript viewer turn usage across a TTSR rewind", () => {
	it("shows one usage line, on the rerun's reply, with both requests", () => {
		save(prompt("explain"), reply("draft reply", "aborted", 200), reminder, reply("final reply", "stop", 300));
		expect(openViewer().read()).toEqual(["draft reply", "final reply", "520 tok this turn"]);
	});

	it("moves the usage line to the rerun's reply when the reminder and the rerun arrive in later reads", () => {
		save(prompt("explain"), reply("draft reply", "aborted", 200));
		const viewer = openViewer();
		expect(viewer.read()).toEqual(["draft reply", "210 tok this turn"]);
		save(reminder);
		viewer.read();
		save(reply("final reply", "stop", 300));
		expect(viewer.read()).toEqual(["draft reply", "final reply", "520 tok this turn"]);
	});

	it.each([
		["the rewind was cancelled", [cancelled]],
		["the rewind was cancelled after its reminder", [reminder, cancelled]],
		["only a deferred notice follows the user's abort", [deferredNotice]],
	])("keeps the aborted reply's own usage line when %s", (_label, records) => {
		save(prompt("explain"), reply("draft reply", "aborted", 200), ...records, reply("final reply", "stop", 300));
		expect(openViewer().read()).toEqual(["draft reply", "210 tok this turn", "final reply", "310 tok this turn"]);
	});
});
