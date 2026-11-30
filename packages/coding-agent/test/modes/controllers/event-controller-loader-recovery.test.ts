/**
 * The working-row invariant: `agent_start` shows the turn's row; a transient row
 * (auto-compaction, auto-retry) replaces it; once the session streams again the turn's
 * row comes back. Also the OSC 9;4 progress bracket around those transitions.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgTerminalShowProgress } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type WorkingSpec, workingMessage } from "../../../src/ui/dock/working";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { AGENT_START, agentEnd, agentPause, toolEnd, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();
beforeEach(() => vi.useFakeTimers());
afterEach(() => setSystemTime());

function createContext(options: { terminalProgress?: boolean } = {}) {
	const streamState = { isStreaming: false };
	if (options.terminalProgress) cfgTerminalShowProgress.set(settings, true);
	const setProgress = vi.fn((_active: boolean) => {});
	const ctx = createInteractiveModeContext({
		setTerminalProgress: setProgress,
		session: {
			get isStreaming() {
				return streamState.isStreaming;
			},
		},
	});
	const progress = () => setProgress.mock.calls.map(call => call[0]);
	return { ctx, streamState, setProgress, progress, controller: new EventController(ctx) };
}

const END = agentEnd();
const PAUSE = agentPause(false);
const COMPACTION_START: AgentSessionEvent = {
	type: "auto_compaction_start",
	reason: "overflow",
	action: "context-full",
};
const COMPACTION_END = {
	type: "auto_compaction_end",
	action: "context-full",
	result: { summary: "s", shortSummary: "s", tokensBefore: 10, details: {}, firstKeptEntryId: undefined },
	willRetry: true,
} as unknown as AgentSessionEvent;
const RETRY_START: AgentSessionEvent = {
	type: "auto_retry_start",
	attempt: 1,
	maxAttempts: 3,
	delayMs: 1000,
	errorMessage: "overloaded",
};
const TASK_END = toolEnd("call-task-1", "task", { content: [], details: {} });

describe("EventController loader recovery after overflow maintenance", () => {
	it.each([
		["auto-compaction", [COMPACTION_START, COMPACTION_END], "compaction"],
		["auto-retry", [RETRY_START, AGENT_START], "retry"],
	] as const)("re-shows the Working… row after %s resumes the turn", async (_name, [overlay, resume], transient) => {
		const { ctx, streamState, controller } = createContext();
		await controller.handleEvent(AGENT_START);
		expect(ctx.working).toBe("turn");

		// The held agent_end keeps the session streaming through recovery.
		streamState.isStreaming = true;
		await controller.handleEvent(overlay);
		expect(ctx.working).toBe(transient);
		await controller.handleEvent(resume);
		expect(ctx.working).toBe("turn");
		await controller.handleEvent(AGENT_START);
		expect(ctx.working).toBe("turn");
	});

	it("counts the auto-retry wait down from the attempt's start", async () => {
		const { ctx, streamState, controller } = createContext();
		setSystemTime(1_000_000);
		streamState.isStreaming = true;
		await controller.handleEvent(RETRY_START);
		const showWorking = ctx.showWorking as unknown as { mock: { calls: [string, WorkingSpec][] } };
		const spec = showWorking.mock.calls.at(-1)![1];
		expect(spec.variant).toEqual({ kind: "retry", attempt: 1, max: 3, delayMs: 1000, reason: "overloaded" });
		expect(spec.interruptKey).toBe("escape");
		const line = (now: number) => workingMessage(spec, now, key => key);
		expect(line(spec.startedAt)).toContain("Retrying (1/3) in 1.0s");
		expect(line(spec.startedAt + 400)).toContain("in 600ms");
		expect(line(spec.startedAt + 2_400)).toContain("in 0ms");
	});

	it.each([
		[true, "turn"],
		[false, undefined],
	] as const)(
		"tool_execution_end after a transient row took the row down (streaming=%p) leaves %p",
		async (streaming, working) => {
			const { ctx, streamState, controller } = createContext();
			await controller.handleEvent(AGENT_START);
			streamState.isStreaming = streaming;
			ctx.clearWorking();
			await controller.handleEvent(TASK_END);
			expect(ctx.working).toBe(working);
		},
	);

	it.each([
		[
			"through auto-compaction inside a live turn",
			[AGENT_START, COMPACTION_START, COMPACTION_END],
			[AGENT_START, END],
		],
		["around auto-compaction outside a turn", [COMPACTION_START], [COMPACTION_END]],
		["for a turn that starts during auto-compaction", [COMPACTION_START, AGENT_START, COMPACTION_END], [END]],
		["through a pause until an abort ends the run", [AGENT_START, COMPACTION_START, COMPACTION_END, PAUSE], [END]],
		["for a scheduled continuation that does start", [AGENT_START, PAUSE, AGENT_START], [END]],
	])("keeps OSC 9;4 progress on %s and ends it once", async (_name, busy, finish) => {
		const { progress, controller } = createContext({ terminalProgress: true });
		for (const event of busy) await controller.handleEvent(event);
		expect(progress()).toEqual([true]);
		for (const event of finish) await controller.handleEvent(event);
		expect(progress()).toEqual([true, false]);
	});

	it("reports OSC 9;4 activity to Tern even when the setting is off", async () => {
		const program = Bun.env.TERM_PROGRAM;
		try {
			Bun.env.TERM_PROGRAM = "vscode";
			const outside = createContext();
			await outside.controller.handleEvent(AGENT_START);
			expect(outside.setProgress).not.toHaveBeenCalled();

			Bun.env.TERM_PROGRAM = "tern";
			const { progress, controller } = createContext();
			await controller.handleEvent(AGENT_START);
			await controller.handleEvent(END);
			expect(progress()).toEqual([true, false]);
		} finally {
			if (program === undefined) delete Bun.env.TERM_PROGRAM;
			else Bun.env.TERM_PROGRAM = program;
		}
	});
});
