/**
 * Agent Hub transcript viewer contracts:
 * - It opens as a fullscreen overlay whose keys reach the viewer: the draft editor holds focus when
 *   the agent takes messages, and a read-only advisor's viewer still answers Esc and the hub key.
 * - It parses a subagent's `edit` calls in the mode the subagent's edit tool read them in (the
 *   parent's settings resolved for each reply's model), so cards name their target files, not `…`.
 * - It settles a backgrounded call's card with the job's last frame, which the session recorded when
 *   the job settled after the call's result, and draws the files it changed where the record lands.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { cfgDisplayShowRequestWarnings } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { type AgentKind, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fullscreenMenuView, transcriptFocus } from "../src/modes/controllers/selector-views";
import "../src/ui/tools";
import { AgentTranscriptViewer } from "../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../src/ui/overlays/panels/agent-transcript-viewer-model";
import { JOB_RESULT_CUSTOM_TYPE } from "../src/session/transcript/tool-execution";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE } from "../src/session/compaction/labels";
import { SHAKE_DELTA_TYPE } from "../src/session/compaction/types";
import { ZERO_USAGE } from "./helpers/agent-session-9";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { mountLayer } from "./helpers/layer-terminal";

const AGENT_ID = "Main/agent";
const tempDir = TempDir.createSync("omp-transcript-viewer-");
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

it.each([true, false])("renders archived request warnings only when enabled (%s)", async showRequestWarnings => {
	cfgDisplayShowRequestWarnings.set(settings, showRequestWarnings);
	const sessionFile = tempDir.join("request-warning.jsonl");
	const timestamp = new Date().toISOString();
	const entries = [
		{ type: "session", version: 3, id: AGENT_ID, timestamp },
		{
			type: "message",
			id: "reply",
			parentId: null,
			timestamp,
			message: {
				...createAssistantMessage("Reply after a slow request."),
				ttft: 70_000,
				providerRetries: [{ at: 1, attempt: 1, maxAttempts: 2, status: 503, delayMs: 1_000 }],
			},
		},
	];
	await Bun.write(sessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const { model } = viewerModel("sub", 40, sessionFile);
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 120, rows: 40 });
	teardown.push(() => viewer.dispose());

	const screen = Bun.stripANSI(viewer.render(120).join("\n"));
	expect(screen).toContain("Reply after a slow request.");
	expect(screen.includes("1 provider retry (503)")).toBe(showRequestWarnings);
	expect(screen.includes("first token after")).toBe(showRequestWarnings);
});

it("names each reply's edit target in the mode its model selects", async () => {
	cfgEditModelVariants.set(settings, { "claude-sonnet": "hashline" });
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
		editReply("sl", "openai", "gpt-5.5", "@@:open src/sloppy-target.ts\n@@:find\nold\n@@:rep\nnew\n"),
		editReply("hunk", "openai", "gpt-5.5", "*** Edit File: src/archived-hunk.ts\n*** ReplaceN\n-old\n+new\n"),
		// Archived calls can still name their target with the retired file-wide modifier.
		editReply("old", "openai", "gpt-5.5", "*** Edit File: src/legacy.ts all\n*** Find\nold\n*** Replace\nnew\n"),
	];
	await Bun.write(sessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const { model } = viewerModel("sub", 40, sessionFile);
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 120, rows: 40 });
	teardown.push(() => viewer.dispose());

	const heads = viewer
		.render(120)
		.map(row => Bun.stripANSI(row))
		.filter(row => row.includes("Edit:"));
	expect(heads).toEqual([
		expect.stringContaining("src/hashline-target.ts"),
		expect.stringContaining("src/sloppy-target.ts"),
		expect.stringContaining("src/archived-hunk.ts"),
		expect.stringContaining("src/legacy.ts"),
	]);
});

it("replays compaction methods, token counts, warnings and legacy handoffs alongside idle and shake markers", async () => {
	const timestamp = new Date().toISOString();
	const base = { timestamp, parentId: null };
	const marker = { method: "shake", trigger: "shake", tokensBefore: 90, tokensAfter: 30 };
	const entries = [
		{ type: "session", version: 3, id: AGENT_ID, timestamp },
		{
			...base,
			type: "compaction",
			id: "c",
			method: "spotlight",
			summary: "Earlier edits",
			firstKeptEntryId: "u",
			tokensBefore: 500,
			tokensAfter: 75,
			warning: "Limited savings",
		},
		{
			...base,
			type: "message",
			id: "remote",
			message: {
				role: "compactionSummary",
				summary: "Remote resume point",
				method: "remote",
				tokensBefore: 900,
				tokensAfter: 120,
				timestamp: 0,
			},
		},
		{
			...base,
			type: "custom_message",
			id: "idle",
			customType: IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
			content: "Stored label",
			display: true,
			details: { method: "remote", trigger: "model-switch", tokensBefore: 900, tokensAfter: 120 },
		},
		{
			...base,
			type: "message",
			id: "m",
			message: {
				role: "compactionSummary",
				summary: "Scanned files",
				method: "smolscan",
				tokensBefore: 300,
				tokensAfter: 20,
				timestamp: 0,
			},
		},
		{
			...base,
			type: "custom_message",
			id: "h",
			customType: "handoff",
			content: "<handoff-context>Pending edits</handoff-context>",
			display: true,
		},
		{
			...base,
			type: "custom_message",
			id: "i",
			customType: IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
			content: "Stored label",
			display: true,
			details: { ...marker, method: "soft", trigger: "idle-timer" },
		},
		{ ...base, type: "custom", id: "s", customType: SHAKE_DELTA_TYPE, data: { marker } },
	];
	const sessionFile = tempDir.join("compaction.jsonl");
	await Bun.write(sessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const { model } = viewerModel("sub", 80, sessionFile);
	const viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 120, rows: 80 });
	teardown.push(() => viewer.dispose());

	const collapsed = viewer.text();
	expect(collapsed).toContain("Spotlit · 500→75");
	expect(collapsed.match(/Server compacted/g)).toHaveLength(1);
	expect(collapsed).toContain("Server compacted · on model switch · 900→120");
	expect(collapsed).toContain("Smolscanned · 300→20");
	expect(collapsed).toContain("Handed off");
	expect(collapsed).toContain("Soft compacted · while idle · 90 → 30 tokens");
	expect(collapsed).toContain("Shaken · 90 → 30 tokens");
	expect(collapsed).not.toContain("Limited savings");
	model.toggleExpanded();
	const expanded = viewer.text();
	expect(expanded).toContain("Spotlit from 500 to 75 tokens");
	expect(expanded).toContain("Limited savings");
	expect(expanded).toContain("Pending edits");
});

it("shows a backgrounded call's output and files from the session's record of its job", async () => {
	const at = new Date().toISOString();
	const message = (id: string, body: object) => ({
		type: "message",
		id,
		parentId: null,
		timestamp: at,
		message: body,
	});
	const sessionFile = tempDir.join("job-changes.jsonl");
	const entries = [
		{ type: "session", version: 3, id: AGENT_ID, timestamp: at },
		message("call", {
			role: "assistant",
			content: [{ type: "toolCall", id: "bash-call", name: "bash", arguments: { command: "./generate" } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			usage: ZERO_USAGE,
			timestamp: Date.now(),
		}),
		message("result", {
			role: "toolResult",
			toolCallId: "bash-call",
			toolName: "bash",
			content: [{ type: "text", text: "Backgrounded as job bash-1." }],
			details: { async: { state: "running", jobId: "bash-1", type: "bash" } },
			isError: false,
			timestamp: Date.now(),
		}),
		{
			type: "custom",
			id: "job-result",
			parentId: null,
			timestamp: at,
			customType: JOB_RESULT_CUSTOM_TYPE,
			data: {
				toolCallId: "bash-call",
				toolName: "bash",
				result: {
					content: [{ type: "text", text: "Generated the notes file." }],
					details: {
						async: { state: "completed", jobId: "bash-1", type: "bash" },
						exitCode: 0,
						changes: [
							{
								tool: "write",
								mode: "execute",
								exitCode: 0,
								args: { path: "/repo/generated-notes.txt", content: "hello\n" },
								inner: { resolvedPath: "/repo/generated-notes.txt" },
							},
						],
					},
				},
			},
		},
	];
	await Bun.write(sessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	const { model } = viewerModel("sub", 40, sessionFile);
	const blocks = model.blocks();
	expect(blocks.map(block => `${block.kind}:${block.id}`)).toEqual([
		"assistant:call",
		"tool:bash-call",
		"tool:bash-call:change:0",
	]);
	const bash = blocks[1]!;
	if (bash.kind !== "tool") throw new Error("Expected the bash card");
	expect(bash.call.facts.result()?.content).toEqual([{ type: "text", text: "Generated the notes file." }]);
});
