import { describe, expect, test } from "bun:test";
import type { Agent, AgentEvent } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { StreamingEditGuard } from "@oh-my-pi/pi-coding-agent/session/stream-guards";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const failure: AgentEvent = {
	type: "tool_stream_update",
	toolCallId: "call-edit-1",
	toolName: "edit",
	update: {
		generation: 1,
		streaming: false,
		files: [{ path: "src/broken.ts", error: "Failed to find expected lines" }],
	},
};

function createHarness() {
	const state = {
		settings: Settings.isolated({ "edit.streamingAbort": true }),
		promptSequence: 0,
		promptGeneration: 0,
		disposed: false,
		refused: false,
	};
	const aborts: unknown[] = [];
	const appended: Record<string, unknown>[] = [];
	const persisted: unknown[][] = [];
	const notices: { level: string; message: string }[] = [];
	const tasks: ((signal: AbortSignal) => Promise<void>)[] = [];
	let continueCount = 0;
	const guard = new StreamingEditGuard({
		agent: {
			abort(reason?: unknown) {
				aborts.push(reason);
			},
			appendMessage(message: unknown) {
				appended.push(message as Record<string, unknown>);
			},
			waitForIdle: async () => {},
			continue: async () => {
				continueCount++;
			},
		} as unknown as Agent,
		settings: state.settings,
		sessionManager: {
			appendCustomMessageEntry(...args: unknown[]) {
				persisted.push(args);
			},
		} as unknown as SessionManager,
		isDisposed: () => state.disposed,
		promptGeneration: () => state.promptGeneration,
		promptSequence: () => state.promptSequence,
		emitNotice(...args: unknown[]) {
			notices.push({ level: String(args[0]), message: String(args[1]) });
		},
		schedulePostPromptTask(task) {
			tasks.push(task);
		},
		latestRunRefused: () => state.refused,
	});
	return { guard, state, aborts, appended, persisted, notices, tasks, continueCount: () => continueCount };
}

async function runRecoveryTask(task: ((signal: AbortSignal) => Promise<void>) | undefined): Promise<void> {
	if (!task) throw new Error("expected a scheduled recovery task");
	await task(new AbortController().signal);
}

describe("streaming edit recovery", () => {
	test("re-drives the run with the preview diagnostic", async () => {
		const harness = createHarness();
		harness.guard.maybeAbort(failure);
		expect(harness.tasks).toHaveLength(1);
		await runRecoveryTask(harness.tasks[0]);

		const message = harness.appended[0];
		if (!message) throw new Error("expected an appended recovery message");
		expect(message.customType).toBe("streaming-edit-recovery");
		expect(message.display).toBe(false);
		expect(message.attribution).toBe("agent");
		const content = String(message.content);
		expect(content).toContain("src/broken.ts");
		expect(content).toContain("Failed to find expected lines");
		expect(content).toContain("Read the target file again");

		const persisted = harness.persisted[0];
		if (!persisted) throw new Error("expected a persisted recovery entry");
		expect(persisted[0]).toBe("streaming-edit-recovery");
		expect(persisted[2]).toBe(false);

		expect(harness.continueCount()).toBe(1);
		const info = harness.notices.find(notice => notice.level === "info");
		expect(info?.message).toContain("attempt 1/2");
	});

	test.each(["promptSequence", "promptGeneration"] as const)("skips recovery after %s changes", async key => {
		const { guard, state, tasks, appended, continueCount } = createHarness();
		guard.maybeAbort(failure);
		state[key]++;
		await runRecoveryTask(tasks[0]);
		expect(appended).toEqual([]);
		expect(continueCount()).toBe(0);
	});

	// Failure mode: the run the failed edit belonged to ends on a refusal its admission accepted, and the recovery still
	// appends its notice and continues the agent: a hidden model call after the refused turn.
	test("drops recovery when the run ends refused", async () => {
		const { guard, state, tasks, appended, persisted, continueCount } = createHarness();
		guard.maybeAbort(failure);
		state.refused = true;
		await runRecoveryTask(tasks[0]);
		expect(appended).toEqual([]);
		expect(persisted).toEqual([]);
		expect(continueCount()).toBe(0);
	});

	test("warns when the recovery budget is spent and resets it for a new prompt", () => {
		const { guard, state, tasks, aborts, notices } = createHarness();
		for (let attempt = 0; attempt < 3; attempt++) {
			guard.maybeAbort(failure);
			guard.reset();
		}
		expect(aborts).toHaveLength(3);
		expect(tasks).toHaveLength(2);
		expect(notices.find(notice => notice.level === "warning")?.message).toContain("stopped auto-recovery");
		state.promptSequence++;
		guard.maybeAbort(failure);
		expect(tasks).toHaveLength(3);
	});
});
