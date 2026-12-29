import { describe, expect, it, vi } from "bun:test";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import { type AssistantMessage, Effort } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { TranscriptEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import {
	cfgCompactionIdleEnabled,
	cfgCompactionIdleMethodOrder,
	cfgCompactionIdleThresholdTokens,
	cfgCompactionSpotlightTargetTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgHideThinkingBlock } from "@oh-my-pi/pi-coding-agent/session/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { withTimeout } from "@oh-my-pi/pi-utils";

import { appendTrimmableTurn, assistantMessage, stubTool, toolCallResponse } from "../helpers/agent-session-8";
import { createModeTerminal } from "../helpers/mode-terminal";
import { nativeShell } from "../helpers/native-shell";
import { toolEnd } from "../helpers/tcodingagen17";
import { createModeHarness, useModeHarness } from "../helpers/tcodingagen19";

const USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The wire id of the node holding `node` (every node below a region has one). */
function parentOf(node: { readonly id: string; readonly parent: string | null }): string {
	if (node.parent === null) throw new Error(`${node.id} has no parent`);
	return node.parent;
}

const message: AssistantMessage = {
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "Considering the request carefully." },
		{ type: "text", text: "Answer after thinking." },
	],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	stopReason: "stop",
	usage: USAGE,
	timestamp: 10,
};

const reminder: TranscriptEvent = {
	type: "todo_reminder",
	todos: [{ content: "Add tests", status: "in_progress" }],
	attempt: 1,
	maxAttempts: 3,
};

it.each([0, 4_000])("only plans a cold-resume preview after the run settles (cache read: %i)", async cacheRead => {
	const usage = { ...USAGE, input: 12_000 - cacheRead, cacheRead, totalTokens: 12_000 };
	const mock = createMockModel({
		provider: "anthropic",
		id: "claude-sonnet-4-5",
		responses: [
			{ ...toolCallResponse("pause", {}, "pause-1"), usage },
			{ ...toolCallResponse("pause", {}, "pause-2"), usage },
			{ content: ["done"], usage },
		],
	});
	const live = await createModeHarness({
		agent: { streamFn: mock.stream },
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		session: () => ({
			autoTitle: false,
			cacheWarmer: new CacheWarmer({
				stream: mock.stream,
				getMode: () => "off",
				getPromptTokens: () => 0,
			}),
		}),
	});
	try {
		const { mode, session } = live;
		const timestamp = Date.now() - 86_400_000;
		appendTrimmableTurn(session.sessionManager, timestamp);
		session.sessionManager.appendMessage(
			assistantMessage("Previous cache hit", {
				timestamp,
				usage: { ...USAGE, cacheRead: 4_000, totalTokens: 4_000 },
			}),
		);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		cfgCompactionIdleEnabled.set(session.settings, true);
		cfgCompactionIdleMethodOrder.set(session.settings, ["shake"]);
		cfgCompactionIdleThresholdTokens.set(session.settings, 8_000);
		cfgCompactionSpotlightTargetTokens.set(session.settings, 1_000);

		const steps = Array.from({ length: 2 }, () => ({
			started: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		}));
		let next = 0;
		session.agent.setTools([
			stubTool("pause", async () => {
				const step = steps[next++]!;
				step.started.resolve();
				await step.release.promise;
				return { content: [{ type: "text", text: "released" }], details: {} };
			}),
		]);
		mode.eventController.subscribeToAgent();
		mode.syncComposerState();
		await using ui = await nativeShell(mode.shell);
		const mark = expect.objectContaining({ act: "compaction.cancel" });
		const marks = () => ui.node("meter", "context").p.marks ?? [];
		expect(session.getPromptCacheStatus()?.reason?.kind).toBe("expired");
		expect(marks()).not.toContainEqual(mark);

		const planner = vi.spyOn(compaction, "planProgressiveShake");
		const run = session.prompt("continue the old task");
		try {
			const previews = [];
			for (const step of steps) {
				await withTimeout(step.started.promise, 2_000, "tool did not start");
				mode.syncComposerState();
				previews.push(marks());
				step.release.resolve();
			}
			expect(planner).not.toHaveBeenCalled();
			for (const marks of previews) expect(marks).not.toContainEqual(mark);
		} finally {
			for (const step of steps) step.release.resolve();
			await run;
		}
		await session.waitForIdle();
		if (cacheRead === 0) {
			expect(marks()).toContainEqual(mark);
		} else {
			expect(marks()).not.toContainEqual(mark);
			expect(planner).not.toHaveBeenCalled();
		}
	} finally {
		await live.dispose();
	}
});

describe("turn states", () => {
	const harness = useModeHarness({
		eventBus: true,
		setToolUIContext: () => {},
		terminal: { columns: 120, rows: 32 },
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
	});

	it("hides and shows a finished reply’s thinking when thinking visibility changes", async () => {
		const { mode } = harness;

		mode.noteDisplayableThinkingContent(message);
		mode.presentAssistant(message);
		await using ui = await nativeShell(mode.shell);
		const reply = parentOf(ui.node("section"));
		const kinds = () => ui.get(reply).c.map(child => ui.get(child).k);
		expect(kinds()).toEqual(["section", "md"]);
		mode.hideThinkingBlock = true;
		expect(kinds()).toEqual(["md"]);
		expect(ui.node("md").p.text).toBe("Answer after thinking.");
		mode.hideThinkingBlock = false;
		expect(kinds()).toEqual(["section", "md"]);
	});

	it("hides thinking from the first reply when the setting is on at startup", async () => {
		const { session, mode: original } = harness;
		original.stop();
		await original.shell.stop();
		harness.term.dispose();
		session.setThinkingLevel(Effort.High);
		cfgHideThinkingBlock.set(settings, true);
		const term = createModeTerminal({ columns: 120, rows: 32 });
		const mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, new EventBus(), term.frame);
		try {
			mode.presentAssistant(message);
			await using ui = await nativeShell(mode.shell);
			const reply = parentOf(ui.node("md"));
			expect(ui.get(reply).c.map(child => ui.get(child).k)).toEqual(["md"]);
			expect(ui.node("md").p.text).toBe("Answer after thinking.");
		} finally {
			mode.stop();
			await mode.shell.stop();
			term.dispose();
		}
	});

	it("patches a returned background card in place and settles it with its last job frame", async () => {
		const { mode } = harness;
		await using ui = await nativeShell(mode.shell);
		// The harness already started the native shell. Don't renegotiate on the mode's plain terminal.
		mode.isInitialized = true;
		const card = mode.presentToolCall({
			name: "bash",
			args: { command: "sleep 30" },
			tool: undefined,
			id: "job1",
			cwd: "/tmp",
		});
		card.setArgsComplete("job1");
		card.setExecutionStarted("job1");
		mode.pendingTools.set("job1", card);
		const job = { jobId: "job1", type: "bash" };
		await mode.eventController.handleEvent(
			toolEnd("job1", "bash", "started", { details: { async: { ...job, state: "running" } } }),
		);
		const { id } = ui.node("tool");
		const from = ui.tern.frames.length;
		const progress = (text: string, state: "running" | "completed") =>
			mode.eventController.handleEvent({
				type: "tool_execution_update",
				toolCallId: "job1",
				toolName: "bash",
				args: card.call?.args,
				partialResult: { content: [{ type: "text", text }], details: { async: { ...job, state } } },
			});
		await progress("late output", "running");
		expect(ui.get(id).p.status).toBe("running");
		expect(JSON.stringify(ui.tree(id))).toContain("late output");
		await progress("finished", "completed");
		expect(ui.get(id).p.status).toBe("done");
		expect(ui.tern.opsSince(from)).not.toContainEqual(["del", id]);
		expect(ui.tern.doc(ui.sf).settled.has(id)).toBe(true);
	});

	it("sends the todo reminder as a checklist of its own in main, hidden with tool activity", async () => {
		const { mode } = harness;
		mode.presentEvent(() => reminder);
		await using ui = await nativeShell(mode.shell);
		const checklist = ui.node("checklist");
		expect(parentOf(checklist).endsWith("main")).toBe(true);
		expect(checklist.p).toMatchObject({ mode: "reminder", note: "reminder 1/3", role: "omp.notice.todo" });
		mode.toolActivity = "hidden";
		expect(ui.node("checklist").p.hidden).toBe(true);
	});

	it("keeps the todo reminder box’s filled padding rows in terminal rows", () => {
		const { mode } = harness;
		const block = mode.presentEvent(() => reminder);
		const rows = paintNode(staticEnvironment(loadThemeSync("dark"), { now: 0 }), block.node, 60).rows;
		// A filled row above the header and one below the list; the blank row above the box is the separator's.
		expect(rows.map(row => stripEscapes(row).trim())).toEqual([
			"",
			expect.stringContaining("1 incomplete todo - reminder 1/3"),
			"",
			expect.stringContaining("Add tests"),
			"",
		]);
		expect(rows.every(row => row.includes("\x1b[7m"))).toBe(true);
	});

	it("offers Send again once a stopped submission has returned", async () => {
		const { mode } = harness;
		await using ui = await nativeShell(mode.shell);
		const input = mode.startPendingSubmission({ text: "stop me" });
		expect(ui.node("text", "stop").p.text).toBe("Stop");
		// The session returned without running the turn (Esc during setup): no `agent_end` follows.
		mode.finishPendingSubmission(input);
		expect(ui.node("kbd", "send").p.role).toBe("omp.composer.send");
		expect(() => ui.node("text", "stop")).toThrow();
	});

	it("clears the optimistic loading animation when prompt returns without a model turn", async () => {
		const { mode, session } = harness;
		vi.spyOn(session, "prompt").mockResolvedValue(true);
		vi.spyOn(mode, "addMessageToChat").mockReturnValue([]);
		const input = mode.startPendingSubmission({ text: "/extension-no-turn" });
		expect(mode.working).toBe("turn");
		expect(mode.optimisticUserMessageSignature).toBe("/extension-no-turn\u00000");

		await submitInteractiveInput(mode, session, input);

		expect(mode.working).toBeUndefined();
		expect(mode.optimisticUserMessageSignature).toBeUndefined();
		expect(mode.locallySubmittedUserSignatures.has("/extension-no-turn\u00000")).toBe(false);
		expect(mode.hud.status.row()).toBeUndefined();
	});

	it("names a `?` draft’s mode on the composer and leads it with the btw chip", async () => {
		const { mode } = harness;
		await using ui = await nativeShell(mode.shell);
		mode.composer.setText("? what is this");
		mode.isBtwMode = true;
		mode.updateEditorBorderColor();
		const editor = ui.node("editor");
		const line = ui.get(parentOf(editor));
		expect(ui.get(parentOf(line)).p.role).toBe("omp.editor.btw-ask");
		const chip = ui.get(line.c[0]!);
		expect(chip.p).toMatchObject({ role: "omp.composer.mode", title: "Asks a /btw side question" });
		expect(ui.get(chip.c[0]!).k).toBe("icon");
		expect(ui.get(chip.c[0]!).p).toMatchObject({ name: "question" });
		// The chip stands in for the sigil; the question stays prose.
		expect(editor.p.decor).toEqual([{ from: 0, to: 2, s: "hide" }]);
		expect(editor.p.lang).toBeUndefined();
		mode.isBtwMode = false;
		mode.updateEditorBorderColor();
		expect(ui.get(parentOf(ui.node("editor"))).c).toHaveLength(1);
		expect(ui.get(parentOf(line)).p.role).toBe("omp.editor");
	});

	it("reports manual snapcompaction once, in the token divider", async () => {
		const { mode, session } = harness;
		const manager = session.sessionManager;
		manager.appendMessage({ role: "user", content: "Earlier work", timestamp: 1 });
		manager.appendMessage(message);
		const firstKeptEntryId = manager.appendMessage({ role: "user", content: "Continue", timestamp: 11 });
		vi.spyOn(session, "compact").mockImplementation(async () => {
			const summary = "Earlier work summarized";
			const tokensBefore = 692_000;
			manager.appendCompaction(summary, undefined, firstKeptEntryId, tokensBefore, {
				method: "snapcompact",
				tokensAfter: 98_000,
			});
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			return { summary, firstKeptEntryId, tokensBefore, details: { method: "snapcompact" } };
		});
		await using ui = await nativeShell(mode.shell);
		expect(await mode.handleCompactCommand()).toBe("ok");
		const rows = ui.surface().main.filter(node => JSON.stringify(ui.tree(node.id)).includes("Snapcompacted"));
		expect(rows.map(node => node.p.role)).toEqual(["omp.compaction"]);
	});

	it("marks a cancellable compaction on the context meter on cold resume and model switch, cancelled by Backspace at offset 0 or a click", async () => {
		const { mode, session } = harness;
		appendTrimmableTurn(session.sessionManager, 1);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		cfgCompactionIdleEnabled.set(session.settings, true);
		cfgCompactionIdleMethodOrder.set(session.settings, ["shake"]);
		cfgCompactionIdleThresholdTokens.set(session.settings, 1);
		cfgCompactionSpotlightTargetTokens.set(session.settings, 1_000);
		session.modelRegistry.authStorage.keys.setRuntime("openai", "test-key");
		mode.eventController.subscribeToAgent();
		new InputController(mode).setupKeyHandlers();
		mode.syncComposerState();
		await using ui = await nativeShell(mode.shell);

		const meter = () => ui.node("meter", "context");
		const cancelling = expect.objectContaining({ act: "compaction.cancel" });
		// Old resumed session (timestamp: 10) is already marked before any model switch; the draft's line holds no chip.
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "shake",
			reason: "idle-timeout",
			targetTokens: 1_000,
		});
		expect(meter().p.marks).toContainEqual({
			at: expect.any(Number),
			icon: "context.shrink",
			tone: "accent",
			title: "Shake to <1k tokens on send (cold resume) · ⌫ at start or click to cancel",
			act: "compaction.cancel",
		});
		expect(ui.get(parentOf(ui.node("editor"))).c).toHaveLength(1);

		// Pressing Backspace at offset 0 cancels the pending cold-resume compaction and clears the mark.
		mode.composer.field.handlers.onKey?.({ id: "backspace", kind: "press", raw: "\x7f" });
		expect(session.getPendingColdCompaction()).toBeUndefined();
		expect(meter().p.marks ?? []).not.toContainEqual(cancelling);

		// Switching models afterwards re-arms it as a model-switch compaction; a click on the mark cancels that.
		const other = getBundledModel("openai", "gpt-4o-mini")!;
		await session.setModel(other);
		await Promise.resolve();
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "shake",
			reason: "model-switch",
			targetTokens: 1_000,
		});
		expect(meter().p.marks).toContainEqual(
			expect.objectContaining({
				title: "Shake to <1k tokens on send (model switch) · ⌫ at start or click to cancel",
				act: "compaction.cancel",
			}),
		);
		ui.send({ ev: "action", sf: ui.sf, id: meter().id, act: "compaction.cancel" });
		expect(session.getPendingColdCompaction()).toBeUndefined();
		expect(meter().p.marks ?? []).not.toContainEqual(cancelling);
	});
});
