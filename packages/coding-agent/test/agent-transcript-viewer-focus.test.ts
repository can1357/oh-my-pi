/**
 * Agent Hub transcript viewer contracts:
 * - It opens as a fullscreen overlay whose keys reach the viewer: the draft editor holds focus when
 *   the agent takes messages, and a read-only advisor's viewer still answers Esc and the hub key.
 * - It parses a subagent's `edit` calls in the mode the subagent's edit tool read them in (the
 *   parent's settings resolved for each reply's model), so cards name their target files, not `…`.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { type AgentKind, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fullscreenMenuView, transcriptFocus } from "../src/modes/controllers/selector-views";
import "../src/ui/tools";
import { AgentTranscriptViewer } from "../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../src/ui/overlays/panels/agent-transcript-viewer-model";
import { ZERO_USAGE } from "./helpers/agent-session-9";
import { mountLayer } from "./helpers/layer-terminal";

const AGENT_ID = "Main/agent";
const tempDir = TempDir.createSync("@omp-transcript-viewer-");
const teardown: Array<() => void> = [];
beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterEach(async () => {
	for (const dispose of teardown.splice(0)) dispose();
	resetSettingsForTest();
	await tempDir.remove();
});

function viewerModel(kind: AgentKind, rows: number, sessionFile?: string) {
	const registry = new AgentRegistry();
	registry.register({
		id: AGENT_ID,
		displayName: AGENT_ID,
		kind,
		parentId: "Main",
		session: null,
		sessionFile,
		status: "parked",
	});
	const onClose = vi.fn<() => void>();
	const onHubClose = vi.fn<() => void>();
	const model = new AgentTranscriptViewerModel({
		transcript: agentTranscriptSource,
		agentId: AGENT_ID,
		registry,
		lifecycle: () => ({ ensureLive: () => Promise.reject(new Error("not revived in this test")) }),
		terminalRows: () => rows,
		expandKeys: ["ctrl+o"],
		hubKeys: ["ctrl+s"],
		onClose,
		onHubClose,
		settings,
	});
	teardown.push(() => model.dispose());
	return { model, onClose, onHubClose };
}

function mountOverlay(kind: AgentKind) {
	const viewer = viewerModel(kind, 24);
	const term = createTestTerminal(
		() => ({ layer: fullscreenMenuView("agent-transcript", AgentTranscriptViewer({ model: viewer.model })) }),
		{ columns: 80, rows: 24, theme: currentTheme() },
	);
	teardown.push(() => term.dispose());
	term.focus(transcriptFocus(term.surface.layer()[0]!));
	term.render();
	return { ...viewer, term };
}

it("closes a read-only advisor viewer on Esc and hands the hub key back", () => {
	const { term, model, onClose, onHubClose } = mountOverlay("advisor");
	expect(model.sendable).toBe(false);
	term.press("escape");
	expect(onClose).toHaveBeenCalledTimes(1);
	term.press("ctrl+s");
	expect(onHubClose).toHaveBeenCalledTimes(1);
});

it("types into the draft of an agent that takes messages; Esc clears the draft before closing", () => {
	const { term, model, onClose } = mountOverlay("sub");
	expect(model.sendable).toBe(true);
	term.type("hi");
	expect(model.draft.text).toBe("hi");
	term.press("escape");
	expect(model.draft.text).toBe("");
	expect(onClose).not.toHaveBeenCalled();
});

it("names each reply's edit target in the mode its model selects", async () => {
	// Default `edit.mode` is hashline; the GPT reply's model variant writes sloppy envelopes.
	cfgEditModelVariants.set(settings, { "gpt-5": "sloppy" });
	const editReply = (id: string, provider: string, model: string, input: string) => ({
		type: "message",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: `${id}-call`, name: "edit", arguments: { input } }],
			api: "anthropic-messages",
			provider,
			model,
			stopReason: "toolUse",
			usage: ZERO_USAGE,
			timestamp: Date.now(),
		},
	});
	const sessionFile = tempDir.join("session.jsonl");
	const entries = [
		{ type: "session", version: 3, id: AGENT_ID, timestamp: new Date().toISOString() },
		editReply("hl", "anthropic", "claude-sonnet-4-5", "[src/hashline-target.ts#A1B2]\nPUT 3\n+hello\n"),
		editReply("sl", "openai", "gpt-5.5", "*** Edit File: src/sloppy-target.ts\n*** Find\nold\n*** Replace\nnew\n"),
	];
	await Bun.write(sessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const reads = vi.spyOn(agentTranscriptSource, "readFrom");
	const { model } = viewerModel("sub", 40, sessionFile);
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 120, rows: 40 });
	teardown.push(() => viewer.dispose());
	await reads.mock.results[0]?.value;
	reads.mockRestore();

	const heads = viewer
		.render(120)
		.map(row => Bun.stripANSI(row))
		.filter(row => row.includes("Edit:"));
	expect(heads).toEqual([
		expect.stringContaining("src/hashline-target.ts"),
		expect.stringContaining("src/sloppy-target.ts"),
	]);
});
