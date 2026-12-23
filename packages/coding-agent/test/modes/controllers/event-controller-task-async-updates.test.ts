/**
 * Final async `task`/job snapshots vs. the tool call's own lifecycle. A final async frame arriving
 * BEFORE the call's end is partial: the block stays tracked so `tool_execution_end` still delivers the
 * result (the "disappearing task call"). One arriving AFTER an end that parked the block as
 * background finalizes and untracks it. The files a backgrounded call's job changed show as cards
 * once its settled frame lands; a rebuild from the session's record of that frame (a resume) shows
 * the call's final output and those files.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { JOB_RESULT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { type BashToolDetails, formatBackgroundNotice } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import type { CoordinationDetails } from "@oh-my-pi/pi-coding-agent/tools/details/wait";
import { isSettled } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { TranscriptPresenter } from "../../../src/modes/interactive/transcript";
import { initTheme } from "../../../src/ui/theme/service";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { assistantMessage, feed, toolStart } from "../../helpers/tcodingagen17";
import { blockText, transcriptText } from "../../helpers/transcript-text";

type TaskState = "running" | "completed" | "failed";
type JobState = TaskState | "cancelled";

function taskResult(state: TaskState | undefined, text: string) {
	const details: TaskToolDetails = {
		projectAgentsDir: null,
		results: [],
		totalDurationMs: 5,
		...(state ? { async: { state, jobId: "Job1", type: "task" as const } } : {}),
	};
	return { content: [{ type: "text" as const, text }], details };
}

function bashResult(text: string, state: JobState = "running", exitCode?: number) {
	const details: BashToolDetails = {
		async: { state, jobId: "bash-1", type: "bash" },
		...(exitCode === undefined ? {} : { exitCode }),
	};
	return { content: [{ type: "text" as const, text }], details };
}

const end = (toolCallId: string, toolName: string, result: object) => ({
	type: "tool_execution_end",
	toolCallId,
	toolName,
	result,
	isError: false,
});
const update = (toolCallId: string, toolName: string, partialResult: object) => ({
	type: "tool_execution_update",
	toolCallId,
	toolName,
	args: {},
	partialResult,
});
const taskEnd = (state: TaskState, text: string) => end("tc-task", "task", taskResult(state, text));
const taskUpdate = (state: TaskState, text: string) => update("tc-task", "task", taskResult(state, text));
const bashEnd = (text = formatBackgroundNotice("bash-1", 300)) => end("tc-bash", "bash", bashResult(text));
const jobFrame = (text: string, state?: JobState, exitCode?: number) =>
	update("tc-bash", "bash", bashResult(text, state, exitCode));
const callMessage = (id: string, name: string, args: Record<string, unknown>) =>
	assistantMessage([{ type: "toolCall", id, name, arguments: args }], { stopReason: "toolUse", timestamp: 1 });
const toolResult = (toolCallId: string, toolName: string, result: object): ToolResultMessage => ({
	role: "toolResult",
	toolCallId,
	toolName,
	isError: false,
	timestamp: 2,
	...(result as Pick<ToolResultMessage, "content">),
});

describe("EventController async update finalization", () => {
	const sealed: PendingTool[] = [];
	let native = false;

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		initTheme();
	});
	afterEach(() => {
		for (const component of sealed.splice(0)) component.seal();
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	function setup(isStreaming = false) {
		const ctx = createInteractiveModeContext({ session: { isStreaming: true }, viewSession: { isStreaming } });
		vi.spyOn(ctx.shell, "native").mockImplementation(() => native);
		const controller = new EventController(ctx);
		const pending = ctx.pendingTools;
		/** Replays through `UiHelpers` the way a session rebuild does. */
		const replayHelpers = () => {
			ctx.eventController = controller;
			const helpers = new UiHelpers(ctx);
			ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
			return helpers;
		};
		/** The first tool card in the transcript, sealed after the test. */
		const firstCard = () => {
			const card = ctx.shell.transcript.blocks().flatMap(block => {
				const entry = ctx.transcriptEntry(block);
				return entry?.kind === "tool" && entry.tool.call ? [entry.tool] : [];
			})[0]!;
			sealed.push(card);
			return card;
		};
		const start = async (id: string, name: string, args: Record<string, unknown> = {}) => {
			await feed(controller, toolStart(id, name, args));
			const card = pending.get(id)!;
			sealed.push(card);
			return card;
		};
		return {
			ctx,
			controller,
			pending,
			replayHelpers,
			firstCard,
			start,
			feed: (...events: object[]) => feed(controller, ...events),
		};
	}

	const startTask = (fixture: {
		start(id: string, name: string, args?: Record<string, unknown>): Promise<PendingTool>;
	}) => fixture.start("tc-task", "task", { context: "ctx", tasks: [{ agent: "task", task: "work" }] });

	it("keeps the block tracked when a final async frame precedes tool_execution_end", async () => {
		const fixture = setup();
		const card = await startTask(fixture);
		// The job settled while the call is still executing (mixed call).
		await fixture.feed(taskUpdate("completed", "Background task Job1 complete."));
		expect(fixture.pending.get("tc-task")).toBe(card);
		expect(isSettled(card.block.node)).toBe(false);
		// The call's own result still lands and finalizes the block.
		await fixture.feed(taskEnd("completed", "Inline results + spawned listing."));
		expect(fixture.pending.has("tc-task")).toBe(false);
		expect(isSettled(card.block.node)).toBe(true);
	});

	it("does not settle a new foreground command when an older bash on the same ID completes", async () => {
		const fixture = setup(true);
		const old = await fixture.start("tc-bash", "bash", { command: "first" });
		await fixture.feed(bashEnd());
		const next = await fixture.start("tc-bash", "bash", { command: "second" });
		const result = { content: [{ type: "text", text: "Foreground output" }], details: {} };
		await fixture.feed(update("tc-bash", "bash", result), jobFrame("Old command finished", "completed", 0));
		expect(fixture.pending.get("tc-bash")).toBe(next);
		expect(next).not.toBe(old);
		expect(blockText(next.block)).not.toContain("Old command finished");
		expect(blockText(next.block)).toContain("Foreground output");
		await fixture.feed(end("tc-bash", "bash", result));
		expect(blockText(next.block)).toContain("Foreground output");
		expect(fixture.pending.has("tc-bash")).toBe(false);
	});

	it.each(["before", "after"])("renders a wake failure %s a delayed completed return", async timing => {
		const fixture = setup(true);
		const card = await startTask(fixture);
		const wake = (state: TaskState, wakeRevision: number) => {
			const result = taskResult(state, "Wake " + state);
			return update("tc-task", "task", {
				...result,
				details: { ...result.details, async: { state, jobId: "Job2", jobIds: ["Job1"], wakeRevision } },
			});
		};
		await fixture.feed(taskUpdate("completed", "Old"), wake("running", 1));
		if (timing === "before") await fixture.feed(wake("failed", 2));
		await fixture.feed(taskEnd("completed", "Old"));
		if (timing === "after") {
			expect(fixture.pending.get("tc-task")).toBe(card);
			await fixture.feed(wake("failed", 2));
		}
		expect(fixture.pending.has("tc-task")).toBe(false);
		expect(blockText(card.block)).toContain("Wake failed");
	});

	it("keeps a mixed task parked if a wake supersedes its first completion", async () => {
		const fixture = setup(true);
		const card = await startTask(fixture);
		const wake = (state: TaskState) => {
			const result = taskResult(state, `Wake ${state}`);
			result.details.async = { state, jobId: "Job2", jobIds: ["Job1"], type: "task" };
			return update("tc-task", "task", result);
		};
		await fixture.feed(taskUpdate("completed", "Old outcome"), wake("running"), taskEnd("running", "Inline results"));
		expect(fixture.pending.get("tc-task")).toBe(card);
		await fixture.feed(wake("completed"));
		expect(fixture.pending.has("tc-task")).toBe(false);
		expect(blockText(card.block)).toContain("Wake completed");
	});

	it("keeps a parked background block across the next agent turn and finalizes it when its jobs settle", async () => {
		const fixture = setup();
		const card = await startTask(fixture);
		await fixture.feed(taskEnd("running", "Spawned agent `Job1` (job `Job1`)."), { type: "agent_start" });
		expect(fixture.pending.get("tc-task")).toBe(card);
		expect(isSettled(card.block.node)).toBe(true);
		await fixture.feed(taskUpdate("completed", "Background task Job1 complete."));
		expect(fixture.pending.has("tc-task")).toBe(false);
	});

	it.each([
		["early", "completed", "Worker produced the final report."],
		["replay", "failed", "Worker failed to read its input."],
	] as const)("renders the outcome after a %s background task result (%s)", async (arrival, state, outcome) => {
		const fixture = setup(true);
		const { ctx, controller } = fixture;
		const helpers = fixture.replayHelpers();
		const running = taskResult("running", "Spawned background worker.");
		const args = { tasks: [{ task: "work" }] };
		if (arrival === "early") {
			await fixture.feed(end("tc-task", "task", running), toolStart("tc-task", "task", args));
		} else {
			ctx.viewSession.agent.getPendingToolResults = () => [toolResult("tc-task", "task", running)];
			controller.resetTranscriptAnchors();
			helpers.renderSessionContext({ messages: [callMessage("tc-task", "task", args)] } as SessionContext);
			controller.restorePendingToolResults();
			ctx.viewSession.agent.getPendingToolResults = () => [];
		}
		const card = fixture.firstCard();
		ctx.toolOutputExpanded = true;
		await fixture.feed({ type: "agent_start" }, taskUpdate(state, outcome));
		expect(transcriptText(ctx.shell, 120)).toContain(outcome);
		expect(fixture.pending.has("tc-task")).toBe(false);
		expect(isSettled(card.block.node)).toBe(true);
	});

	it("keeps later output in scrollback after replaying a running background task", async () => {
		const fixture = setup();
		const running = taskResult("running", "Spawned background worker.");
		fixture.ctx.viewSession.activeToolExecutionUpdates = () => [update("tc-task", "task", running) as never];
		const reply = assistantMessage(Array.from({ length: 30 }, (_, i) => `Output paragraph ${i + 1}.`).join("\n\n"));
		fixture.replayHelpers().renderSessionContext({
			messages: [
				callMessage("tc-task", "task", { tasks: [{ task: "work" }] }),
				toolResult("tc-task", "task", running),
				reply,
			],
		} as SessionContext);
		await Promise.resolve();

		const term = createTestTerminal(() => ({}), { surface: fixture.ctx.shell.surface, columns: 100, rows: 12 });
		try {
			term.render();
			expect(term.history().join("\n")).toContain("Output paragraph 1.");
			expect(term.screen().join("\n")).toContain("Output paragraph 30.");
		} finally {
			term.dispose();
		}
	});

	it("updates backgrounded Bash until a card row, not just its separator, enters scrollback", async () => {
		const fixture = setup();
		const { ctx } = fixture;
		const columns = 100;
		ctx.presentAssistant(assistantMessage("Earlier assistant reply.")).finalized.set(true);
		const transcript = ctx.shell.transcript;
		const term = createTestTerminal(() => ({ main: transcript.nodes }), { columns, rows: 40 });
		const screen = () => term.screen().join("\n");
		let replays = 0;
		transcript.attach({
			retired: node => term.backend.retired(node),
			contentInHistory: node => term.backend.contentInHistory(node),
			replayHistory: () => replays++,
			redescribe: () => {},
			renew: () => {},
		});
		const frame = async (...events: object[]) => {
			await fixture.feed(...events);
			term.render();
		};
		try {
			const earlierRows = term.rows().length;
			await frame(toolStart("tc-bash", "bash", { command: "run benchmark" }), bashEnd(), jobFrame("First sample"));
			expect(screen()).toContain("First sample");
			expect(term.history()).toEqual([]);

			// Only the separator scrolled off: the card still follows the job.
			const cardRows = term.rows().length - earlierRows - 1;
			term.resize(columns, cardRows);
			expect(term.history()).toHaveLength(earlierRows + 1);
			expect(term.history().at(-1)).toBe("");
			await frame(jobFrame("Second sample"));
			expect(screen()).toContain("Second sample");

			// A card row scrolled off: the card freezes.
			const firstCardRow = term.rows()[0];
			term.resize(columns, cardRows - 1);
			expect(term.history().at(-1)).toBe(firstCardRow);
			await frame(jobFrame("Off-screen sample"));
			expect(screen()).toContain("Second sample");
			expect(screen()).not.toContain("Off-screen sample");
			expect(term.history()).toHaveLength(earlierRows + 2);

			// A rebuild drops the card's rows from scrollback (history is replayed), so it draws the
			// job's latest frame, the one the frozen card dropped, and follows the job again.
			ctx.viewSession.activeToolExecutionUpdates = () => [jobFrame("Off-screen sample") as never];
			const helpers = fixture.replayHelpers();
			// What `InteractiveMode.rebuildChatFromMessages` does when no call is live.
			transcript.retain(new Set());
			expect(replays).toBe(1);
			helpers.renderSessionContext({
				messages: [
					callMessage("tc-bash", "bash", { command: "run benchmark" }),
					toolResult("tc-bash", "bash", bashResult(formatBackgroundNotice("bash-1", 300))),
				],
			} as SessionContext);
			const rebuiltCard = ctx.pendingTools.get("tc-bash")!;
			term.render();
			expect(term.history()).toEqual([]);
			expect(screen()).toContain("Off-screen sample");
			expect(screen()).not.toContain("Second sample");

			// The rebuilt card follows the job again, and freezes again once its content scrolls off.
			await frame(jobFrame("Sample after rebuild"));
			expect(screen()).toContain("Sample after rebuild");
			expect(term.backend.contentInHistory(rebuiltCard.block.node)).toBe(true);
			await frame(jobFrame("Dropped after rebuild", "completed", 0));
			expect(screen()).toContain("Sample after rebuild");
			expect(screen()).not.toContain("Dropped after rebuild");
		} finally {
			transcript.attach(undefined);
			term.dispose();
		}
	});

	it("reports plain-terminal background job results to presenters as final, as omp's own card draws them", async () => {
		const fixture = setup();
		const asked = vi.spyOn(TranscriptPresenter.prototype, "presentationOf");
		const lastPartial = (text: string) =>
			asked.mock.calls
				.flatMap(([block]) => (block.type === "toolCall" ? [block] : []))
				.findLast(block => JSON.stringify(block.result?.content).includes(text))?.isPartial;
		// Reporting a viewport-only Bash card's frames partial would flip the presentation when the
		// card freezes in scrollback and rewrite rows history already holds.
		await fixture.feed(
			toolStart("tc-bash", "bash", { command: "run benchmark" }),
			bashEnd(),
			jobFrame("Running sample"),
		);
		expect(lastPartial("Running sample")).toBe(false);
		// A plain-terminal eval card takes no job frames: its running result is all it will show.
		await fixture.feed(
			toolStart("tc-eval", "eval", { language: "py", code: "run()" }),
			end("tc-eval", "eval", {
				content: [{ type: "text", text: "Eval backgrounded" }],
				details: { async: { state: "running", jobId: "eval-1", type: "eval" } },
			}),
		);
		expect(lastPartial("Eval backgrounded")).toBe(false);
	});

	describe("native rendering", () => {
		beforeEach(() => {
			native = true;
		});
		afterEach(() => {
			native = false;
		});

		/** Runs `events` against a started background Bash card and checks it settled. */
		async function settledBash(...events: object[]) {
			const fixture = setup();
			const card = await fixture.start("tc-bash", "bash", { command: "hyperfine bench" });
			await fixture.feed(...events);
			expect(fixture.pending.has("tc-bash")).toBe(false);
			expect(isSettled(card.block.node)).toBe(true);
			return { card, text: blockText(card.block) };
		}

		it("keeps filling a backgrounded Bash card with its job's output until the job settles", async () => {
			const fixture = setup();
			const card = await fixture.start("tc-bash", "bash", { command: "hyperfine bench" });
			await fixture.feed(
				bashEnd(`Benchmark 1\n\n${formatBackgroundNotice("bash-1", 300)}`),
				jobFrame("Benchmark 1\nBenchmark 2"),
			);
			expect(blockText(card.block)).toContain("Benchmark 2");
			expect(fixture.pending.get("tc-bash")).toBe(card);

			await fixture.feed(jobFrame("Benchmark 1\nBenchmark 2\nSummary", "failed", 1));
			expect(blockText(card.block)).toContain("Summary");
			// The failed job's frame is the call's result.
			expect(card.call?.status()).toBe("error");
			expect(fixture.pending.has("tc-bash")).toBe(false);
			expect(isSettled(card.block.node)).toBe(true);
		});

		it("seals a backgrounded Bash card as cancelled when its job is killed, keeping its output", async () => {
			const { card, text } = await settledBash(bashEnd(), jobFrame("[cancelled]\nBenchmark 1", "cancelled"));
			expect(text).toContain("Benchmark 1");
			expect(text).not.toContain("In background");
			expect(card.call?.status()).toBe("cancelled");
		});

		it("settles a Bash card whose job finished before the call returned", async () => {
			const { text } = await settledBash(jobFrame("all done", "completed", 0), bashEnd());
			expect(text).toContain("all done");
			expect(text).not.toContain("In background");
		});
	});

	it("settles an early wait result while another reported job remains running", async () => {
		const fixture = setup();
		const details: CoordinationDetails = {
			op: "wait",
			jobs: [
				{ id: "Job1", type: "task", status: "completed", label: "Finished work", durationMs: 5 },
				{ id: "Job2", type: "task", status: "running", label: "Background work", durationMs: 5 },
			],
		};
		await fixture.feed(
			end("tc-wait", "wait", {
				content: [{ type: "text", text: "Job1 finished; Job2 is still running." }],
				details,
			}),
			toolStart("tc-wait", "wait"),
		);
		const card = fixture.firstCard();
		fixture.ctx.toolOutputExpanded = true;
		expect(transcriptText(fixture.ctx.shell, 120)).toContain("Job1 Finished work");
		expect(fixture.pending.has("tc-wait")).toBe(false);
		expect(isSettled(card.block.node)).toBe(true);
	});

	it("seals a foreground card orphaned before the next agent turn", async () => {
		const fixture = setup();
		const card = await fixture.start("tc-stale", "wait");
		// A dropped live completion: the timeline owns the card but agent_end cannot find it.
		fixture.pending.delete("tc-stale");
		const later = fixture.ctx.presentToolCall({
			name: "bash",
			args: { command: "echo done" },
			tool: undefined,
			id: "tc-later",
			cwd: process.cwd(),
		});
		sealed.push(later);
		later.updateResult({ content: [{ type: "text", text: "done" }] }, false, "tc-later");
		// The live card at the frontier pins retirement of everything after it.
		expect(isSettled(card.block.node)).toBe(false);
		await fixture.feed({ type: "agent_start" });
		expect(isSettled(card.block.node)).toBe(true);
	});

	describe("files a backgrounded call's job changed", () => {
		const changes = [
			{
				tool: "write",
				mode: "execute",
				exitCode: 0,
				args: { path: "/repo/generated-notes.txt", content: "hello\n" },
				inner: { resolvedPath: "/repo/generated-notes.txt" },
			},
		];
		const lastFrame = {
			content: [{ type: "text", text: "Generated the notes file." }],
			details: { async: { state: "completed", jobId: "bash-1", type: "bash" }, exitCode: 0, changes },
		};
		const settled = (toolCallId: string) => update(toolCallId, "bash", lastFrame);
		const args = { command: "./generate" };

		it("draws them once the job settles", async () => {
			const fixture = setup();
			fixture.ctx.viewSession.messages.push(callMessage("tc-bash", "bash", args));
			await fixture.start("tc-bash", "bash", args);
			await fixture.feed(bashEnd());
			expect(transcriptText(fixture.ctx.shell, 120)).not.toContain("generated-notes.txt");
			await fixture.feed(settled("tc-bash"));
			expect(transcriptText(fixture.ctx.shell, 120)).toContain("generated-notes.txt");
		});

		it("draws nothing for a job of a call the viewed conversation never made", async () => {
			const fixture = setup();
			await fixture.feed(settled("tc-elsewhere"));
			expect(transcriptText(fixture.ctx.shell, 120)).not.toContain("generated-notes.txt");
		});

		it("shows the job's output and files after a rebuild from the session's record of its last frame", () => {
			const fixture = setup();
			fixture.ctx.toolOutputExpanded = true;
			fixture.ctx.viewSession.sessionManager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, {
				toolCallId: "tc-bash",
				toolName: "bash",
				result: lastFrame,
			});
			fixture.replayHelpers().renderSessionContext({
				messages: [
					callMessage("tc-bash", "bash", args),
					toolResult("tc-bash", "bash", bashResult(formatBackgroundNotice("bash-1", 300))),
				],
			} as SessionContext);
			const text = transcriptText(fixture.ctx.shell, 120);
			expect(text).toContain("Generated the notes file.");
			expect(text).not.toContain(formatBackgroundNotice("bash-1", 300));
			expect(text).toContain("generated-notes.txt");
		});

		it("draws them once when a focus rebuild replays the recorded frame", async () => {
			const fixture = setup();
			fixture.ctx.viewSession.sessionManager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, {
				toolCallId: "tc-bash",
				toolName: "bash",
				result: lastFrame,
			});
			const call = callMessage("tc-bash", "bash", args);
			fixture.ctx.viewSession.messages.push(call);
			fixture.replayHelpers().renderSessionContext({
				messages: [call, toolResult("tc-bash", "bash", bashResult(formatBackgroundNotice("bash-1", 300)))],
			} as SessionContext);
			const cards = () => transcriptText(fixture.ctx.shell, 120).split("generated-notes.txt").length - 1;
			const rebuilt = cards();
			expect(rebuilt).toBeGreaterThan(0);
			// The session keeps the job's last frame among its active updates; focus replays it after the rebuild.
			await fixture.feed(settled("tc-bash"));
			expect(cards()).toBe(rebuilt);
		});
	});
});
