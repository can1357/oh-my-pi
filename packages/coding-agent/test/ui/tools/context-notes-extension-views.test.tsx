/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * An extension's `context_notes` in the views that replay a transcript without the session's own cards (Agent
 * Hub viewer, `/copy`, `/rewind`): its result shows, never the submitted text posing as a saved notebook.
 */
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { TranscriptEntryLike } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AgentTranscriptViewer } from "../../../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../../../src/ui/overlays/panels/agent-transcript-viewer-model";
import { CopySelector } from "../../../src/ui/overlays/pickers/copy-selector";
import { RewindSelector } from "../../../src/ui/overlays/pickers/rewind-selector";
import { type LayerTerminal, mountLayer } from "../../helpers/layer-terminal";

const TS = "2026-01-01T00:00:00.000Z";
const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A prompt, a `context_notes` call submitting `SUBMITTED_TEXT`, and its result. */
function transcript(details: unknown): object[] {
	return [
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: TS,
			message: { role: "user", content: "go", timestamp: 1 },
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: TS,
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "n1", name: "context_notes", arguments: { text: "SUBMITTED_TEXT" } }],
				api: "mock",
				provider: "qq",
				model: "qq",
				stopReason: "toolUse",
				usage,
				timestamp: 2,
			},
		},
		{
			type: "message",
			id: "r1",
			parentId: "a1",
			timestamp: TS,
			message: {
				role: "toolResult",
				toolCallId: "n1",
				toolName: "context_notes",
				content: [{ type: "text", text: "EXTENSION_RESULT" }],
				details,
				isError: false,
				timestamp: 3,
			},
		},
	];
}

const cleanups: (() => void)[] = [];

function mount(view: () => JSXNode): LayerTerminal {
	const layer = mountLayer(view, { columns: 100, rows: 40, focusKind: "editor" });
	cleanups.push(() => layer.dispose());
	return layer;
}

/** The view's text once ctrl+o expanded its cards. */
function expanded(layer: LayerTerminal): string {
	layer.render(100);
	layer.handleInput("\x0f");
	return layer
		.render(100)
		.map(line => Bun.stripANSI(line))
		.join("\n");
}

const noop = (): void => {};

const views: Record<string, (entries: object[], extensionNotes: boolean) => LayerTerminal> = {
	"the Agent Hub viewer": (entries, extensionNotes) => {
		const dir = TempDir.createSync("omp-notes-view-");
		cleanups.push(() => dir.removeSync());
		const file = path.join(dir.path(), "agent.jsonl");
		const header = { type: "session", version: CURRENT_SESSION_VERSION, id: "s", timestamp: TS, cwd: "/tmp" };
		fs.writeFileSync(file, `${[header, ...entries].map(entry => JSON.stringify(entry)).join("\n")}\n`);
		const registry = new AgentRegistry();
		registry.register({
			id: "Sub",
			displayName: "Sub",
			kind: "sub",
			session: null,
			sessionFile: file,
			status: "parked",
		});
		const model = new AgentTranscriptViewerModel({
			transcript: agentTranscriptSource,
			agentId: "Sub",
			registry,
			extensionNotes: () => extensionNotes,
			terminalRows: () => 40,
			expandKeys: ["ctrl+o"],
			hubKeys: ["ctrl+s"],
			onClose: noop,
			onHubClose: noop,
		});
		cleanups.push(() => model.dispose());
		return mount(() => AgentTranscriptViewer({ model }));
	},
	"/copy": (entries, extensionNotes) =>
		mount(() => (
			<CopySelector
				entries={entries as TranscriptEntryLike[]}
				extensionNotes={extensionNotes}
				terminalRows={() => 40}
				onPick={noop}
				onCancel={noop}
			/>
		)),
	"/rewind": (entries, extensionNotes) =>
		mount(() => (
			<RewindSelector
				entries={entries as TranscriptEntryLike[]}
				extensionNotes={extensionNotes}
				terminalRows={() => 40}
				onSelect={noop}
				onCancel={noop}
			/>
		)),
};

describe("an extension's context_notes", () => {
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	});

	describe.each(Object.keys(views))("in %s", name => {
		it("shows its result when its details look like a notebook's", () => {
			const rows = expanded(views[name]!(transcript({ text: "SUBMITTED_TEXT", bytes: 14 }), true));
			expect(rows).toContain("EXTENSION_RESULT");
			expect(rows).not.toContain("Context notes saved");
		});

		it("shows its result when the session that ran it is gone", () => {
			const rows = expanded(views[name]!(transcript(undefined), false));
			expect(rows).toContain("EXTENSION_RESULT");
			expect(rows).not.toContain("Context notes saved");
		});

		it("leaves the built-in notebook's card alone", () => {
			const rows = expanded(views[name]!(transcript({ entryId: "e1", text: "SUBMITTED_TEXT", bytes: 14 }), false));
			expect(rows).toContain("Context notes saved");
			expect(rows).toContain("SUBMITTED_TEXT");
		});
	});
});
