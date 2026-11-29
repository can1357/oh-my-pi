import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	AgentSessionEvent,
	AgentSessionEventListener,
} from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import {
	IdleMaintenance,
	type IdleMaintenanceOptions,
	type IdleMaintenanceSession,
} from "@oh-my-pi/pi-coding-agent/session/idle-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 6; i++) await Promise.resolve();
}

/** Data of every `completion-recap` custom entry on the manager's active branch, oldest first. */
function recapRecords(manager: SessionManager): unknown[] {
	return manager
		.getBranch()
		.flatMap(entry => (entry.type === "custom" && entry.customType === "completion-recap" ? [entry.data] : []));
}

function createAssistantMessage(text = "Done."): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

interface TestHarness {
	session: IdleMaintenanceSession;
	emit(event: AgentSessionEvent): void;
}

function createSession(options: {
	sessionManager: SessionManager;
	messages?: AssistantMessage[];
	runEphemeralTurn?: IdleMaintenanceSession["runEphemeralTurn"];
}): TestHarness {
	const listeners = new Set<AgentSessionEventListener>();
	const messages = options.messages ?? [createAssistantMessage()];
	const session: IdleMaintenanceSession = {
		settings: Settings.isolated({
			"compaction.idleEnabled": false,
			"recap.enabled": true,
			"recap.idleSeconds": 240,
		}),
		sessionManager: options.sessionManager,
		isRunActive: false,
		isStreaming: false,
		hasAdmittedSubmission: false,
		queuedMessageCount: 0,
		isCompacting: false,
		isSessionTransitioning: false,
		model: getBundledModels("anthropic")[0],
		messages,
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		waitForRunEnd: async () => {},
		waitForAdmittedSubmissions: async () => {},
		getContextUsage: () => undefined,
		getGoalModeState: () => undefined,
		getTodoPhases: () => [],
		runIdleCompaction: async () => {},
		promptCacheEntry: undefined,
		runEphemeralTurn:
			options.runEphemeralTurn ??
			(async () => ({
				replyText: "Fixed the parser; the next step is review.",
				assistantMessage: createAssistantMessage(),
			})),
	};
	return {
		session,
		emit(event) {
			for (const listener of Array.from(listeners)) listener(event);
		},
	};
}

function createMaintenance(
	harness: TestHarness,
	options: IdleMaintenanceOptions = {},
): { maintenance: IdleMaintenance; onRecap: ReturnType<typeof vi.fn<(recap: string) => void>> } {
	const onRecap = vi.fn<(recap: string) => void>();
	const maintenance = new IdleMaintenance(harness.session, {
		onRecap,
		...options,
	});
	return { maintenance, onRecap };
}

describe("IdleMaintenance turn-bound completion-recap metadata", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("records a turn-bound recap without adding model messages and clears it on new work", async () => {
		const manager = SessionManager.inMemory();
		const turnId = manager.appendMessage(createAssistantMessage());
		const before = manager.buildSessionContext().messages;
		const tipBefore = manager.getConversationTip();
		const recordRecap = vi.spyOn(manager, "recordRecap");
		const harness = createSession({
			sessionManager: manager,
			runEphemeralTurn: async () => ({
				replyText: "Fixed the parser;\n  the next step is review.",
				assistantMessage: createAssistantMessage(),
			}),
		});
		const { maintenance, onRecap } = createMaintenance(harness);
		try {
			harness.emit({ type: "agent_end", messages: [createAssistantMessage()] });
			await flushMicrotasks();
			vi.advanceTimersByTime(240_000);
			await flushMicrotasks();

			expect(recordRecap).toHaveBeenCalledWith("Fixed the parser;\n  the next step is review.");
			expect(onRecap).toHaveBeenCalledWith("Fixed the parser;\n  the next step is review.");
			expect(recapRecords(manager)).toEqual([
				{
					version: 1,
					sessionId: manager.getSessionId(),
					turnId,
					state: "available",
					text: "Fixed the parser; the next step is review.",
				},
			]);
			expect(manager.buildSessionContext().messages).toEqual(before);
			expect(manager.getConversationTip()).toEqual(tipBefore);

			harness.emit({ type: "agent_start" });
			expect(recapRecords(manager)).toEqual([
				{
					version: 1,
					sessionId: manager.getSessionId(),
					turnId,
					state: "available",
					text: "Fixed the parser; the next step is review.",
				},
				{
					version: 1,
					sessionId: manager.getSessionId(),
					turnId,
					state: "cleared",
				},
			]);
			expect(manager.buildSessionContext().messages).toEqual(before);

			// A second start after clearing does not append a duplicate cleared entry.
			harness.emit({ type: "agent_start" });
			expect(recapRecords(manager)).toHaveLength(2);
		} finally {
			maintenance.dispose();
		}
	});

	it("clears a published recap when auto-compaction starts", async () => {
		const manager = SessionManager.inMemory();
		const turnId = manager.appendMessage(createAssistantMessage());
		const harness = createSession({ sessionManager: manager });
		const { maintenance } = createMaintenance(harness);
		try {
			harness.emit({ type: "agent_end", messages: [createAssistantMessage()] });
			await flushMicrotasks();
			vi.advanceTimersByTime(240_000);
			await flushMicrotasks();
			expect(recapRecords(manager).at(-1)).toMatchObject({ turnId, state: "available" });

			harness.emit({ type: "auto_compaction_start", reason: "threshold", action: "context-full" });
			expect(recapRecords(manager).at(-1)).toEqual({
				version: 1,
				sessionId: manager.getSessionId(),
				turnId,
				state: "cleared",
			});
		} finally {
			maintenance.dispose();
		}
	});

	it.each(["user", "assistant"])("drops a recap after newer %s work arrives during generation", async latestRole => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(createAssistantMessage());
		const { promise, resolve } = Promise.withResolvers<{ replyText: string; assistantMessage: AssistantMessage }>();
		const recordRecap = vi.spyOn(manager, "recordRecap");
		const harness = createSession({ sessionManager: manager, runEphemeralTurn: () => promise });
		const { maintenance, onRecap } = createMaintenance(harness);
		try {
			harness.emit({ type: "agent_end", messages: [createAssistantMessage()] });
			await flushMicrotasks();
			vi.advanceTimersByTime(240_000);
			await flushMicrotasks();

			manager.appendMessage({ role: "user", content: "New work", timestamp: Date.now() });
			if (latestRole === "assistant") manager.appendMessage(createAssistantMessage());
			resolve({ replyText: "The previous turn is finished.", assistantMessage: createAssistantMessage() });
			await flushMicrotasks();

			expect(recordRecap).not.toHaveBeenCalled();
			expect(onRecap).not.toHaveBeenCalled();
			expect(recapRecords(manager)).toEqual([]);
		} finally {
			maintenance.dispose();
		}
	});

	it("drops a recap after a newer user message follows a non-assistant tail", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "First request", timestamp: Date.now() });
		const { promise, resolve } = Promise.withResolvers<{ replyText: string; assistantMessage: AssistantMessage }>();
		const recordRecap = vi.spyOn(manager, "recordRecap");
		const harness = createSession({ sessionManager: manager, runEphemeralTurn: () => promise });
		const { maintenance, onRecap } = createMaintenance(harness);
		try {
			harness.emit({ type: "agent_end", messages: [createAssistantMessage()] });
			await flushMicrotasks();
			vi.advanceTimersByTime(240_000);
			await flushMicrotasks();

			manager.appendMessage({ role: "user", content: "Second request", timestamp: Date.now() });
			resolve({ replyText: "The first request is finished.", assistantMessage: createAssistantMessage() });
			await flushMicrotasks();

			expect(recordRecap).not.toHaveBeenCalled();
			expect(onRecap).not.toHaveBeenCalled();
			expect(recapRecords(manager)).toEqual([]);
		} finally {
			maintenance.dispose();
		}
	});

	it("does not persist completion-recap when the newest session entry is not an assistant message", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "Only user entry", timestamp: Date.now() });
		const recordRecap = vi.spyOn(manager, "recordRecap");
		const harness = createSession({ sessionManager: manager });
		const { maintenance, onRecap } = createMaintenance(harness);
		try {
			harness.emit({ type: "agent_end", messages: [createAssistantMessage()] });
			await flushMicrotasks();
			vi.advanceTimersByTime(240_000);
			await flushMicrotasks();

			expect(recordRecap).toHaveBeenCalledTimes(1);
			expect(onRecap).toHaveBeenCalledTimes(1);
			expect(recapRecords(manager)).toEqual([]);
		} finally {
			maintenance.dispose();
		}
	});

	it("clears a session's recap when it starts work while another session is focused", async () => {
		const main = SessionManager.inMemory();
		const turnId = main.appendMessage(createAssistantMessage());
		const worker = SessionManager.inMemory();
		worker.appendMessage(createAssistantMessage());

		let focused: "main" | "worker" = "main";
		const mainHarness = createSession({
			sessionManager: main,
			runEphemeralTurn: async () => ({ replyText: "Main is done.", assistantMessage: createAssistantMessage() }),
		});
		const workerHarness = createSession({ sessionManager: worker });
		const { maintenance: mainMaintenance } = createMaintenance(mainHarness, {
			isBlocked: () => focused !== "main",
		});
		const { maintenance: workerMaintenance } = createMaintenance(workerHarness, {
			isBlocked: () => focused !== "worker",
		});
		try {
			mainHarness.emit({ type: "agent_end", messages: [createAssistantMessage()] });
			await flushMicrotasks();
			vi.advanceTimersByTime(240_000);
			await flushMicrotasks();
			expect(recapRecords(main).at(-1)).toMatchObject({ turnId, state: "available" });

			// Switch view focus to the worker; main still clears its own recap when it resumes.
			focused = "worker";
			mainMaintenance.refresh();
			workerMaintenance.refresh();
			mainHarness.emit({ type: "agent_start" });

			expect(recapRecords(main).at(-1)).toEqual({
				version: 1,
				sessionId: main.getSessionId(),
				turnId,
				state: "cleared",
			});
			expect(recapRecords(worker)).toEqual([]);
		} finally {
			mainMaintenance.dispose();
			workerMaintenance.dispose();
		}
	});

	it("keeps published and cleared recaps in the session file without changing model context", async () => {
		// Real file I/O runs on real timers; only the recap delay uses the fake clock.
		vi.useRealTimers();
		const dir = await mkdtemp(join(tmpdir(), "omp-recap-"));
		const manager = SessionManager.create(dir, dir);
		const turnId = manager.appendMessage(createAssistantMessage());
		const before = manager.buildSessionContext().messages;
		const harness = createSession({
			sessionManager: manager,
			runEphemeralTurn: async () => ({
				replyText: "Fixed the parser; the next step is review.",
				assistantMessage: createAssistantMessage(),
			}),
		});
		const { maintenance } = createMaintenance(harness);
		let reopened: SessionManager | undefined;
		try {
			await manager.flush();
			vi.useFakeTimers();
			harness.emit({ type: "agent_end", messages: [createAssistantMessage()] });
			await flushMicrotasks();
			vi.advanceTimersByTime(240_000);
			await flushMicrotasks();
			vi.useRealTimers();
			harness.emit({ type: "agent_start" });
			await manager.flush();

			reopened = await SessionManager.open(manager.getSessionFile()!, dir);
			expect(recapRecords(reopened)).toEqual([
				{
					version: 1,
					sessionId: manager.getSessionId(),
					turnId,
					state: "available",
					text: "Fixed the parser; the next step is review.",
				},
				{ version: 1, sessionId: manager.getSessionId(), turnId, state: "cleared" },
			]);
			expect(reopened.buildSessionContext().messages).toEqual(before);
		} finally {
			maintenance.dispose();
			vi.useRealTimers();
			await reopened?.close();
			await manager.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("records a focused session's recap in that session only and drops it when focus leaves during generation", async () => {
		const main = SessionManager.inMemory();
		main.appendMessage(createAssistantMessage());
		const focusedManager = SessionManager.inMemory();
		const focusedTurn = focusedManager.appendMessage(createAssistantMessage());

		let focused: "main" | "worker" = "worker";
		const { promise, resolve } = Promise.withResolvers<{ replyText: string; assistantMessage: AssistantMessage }>();
		const mainHarness = createSession({ sessionManager: main, runEphemeralTurn: () => promise });
		const workerHarness = createSession({
			sessionManager: focusedManager,
			runEphemeralTurn: async () => ({
				replyText: "The focused agent is mid-refactor.",
				assistantMessage: createAssistantMessage(),
			}),
		});
		const { maintenance: mainMaintenance, onRecap: mainOnRecap } = createMaintenance(mainHarness, {
			isBlocked: () => focused !== "main",
		});
		const { maintenance: workerMaintenance } = createMaintenance(workerHarness, {
			isBlocked: () => focused !== "worker",
		});
		try {
			workerHarness.emit({ type: "agent_end", messages: [createAssistantMessage()] });
			await flushMicrotasks();
			vi.advanceTimersByTime(240_000);
			await flushMicrotasks();
			expect(recapRecords(focusedManager)).toEqual([
				{
					version: 1,
					sessionId: focusedManager.getSessionId(),
					turnId: focusedTurn,
					state: "available",
					text: "The focused agent is mid-refactor.",
				},
			]);
			expect(recapRecords(main)).toEqual([]);

			// Now focus main, start a recap, and switch away before it resolves.
			focused = "main";
			mainHarness.emit({ type: "agent_end", messages: [createAssistantMessage()] });
			await flushMicrotasks();
			vi.advanceTimersByTime(240_000);
			await flushMicrotasks();
			focused = "worker";
			resolve({ replyText: "The previous view's recap.", assistantMessage: createAssistantMessage() });
			await flushMicrotasks();
			expect(mainOnRecap).not.toHaveBeenCalled();
			expect(recapRecords(main)).toEqual([]);
		} finally {
			mainMaintenance.dispose();
			workerMaintenance.dispose();
		}
	});

	it("skips blank replies without writing metadata or invoking onRecap", async () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage(createAssistantMessage());
		const recordRecap = vi.spyOn(manager, "recordRecap");
		const harness = createSession({
			sessionManager: manager,
			runEphemeralTurn: async () => ({ replyText: " \n\t ", assistantMessage: createAssistantMessage() }),
		});
		const { maintenance, onRecap } = createMaintenance(harness);
		try {
			harness.emit({ type: "agent_end", messages: [createAssistantMessage()] });
			await flushMicrotasks();
			vi.advanceTimersByTime(240_000);
			await flushMicrotasks();

			expect(recordRecap).not.toHaveBeenCalled();
			expect(onRecap).not.toHaveBeenCalled();
			expect(recapRecords(manager)).toEqual([]);
		} finally {
			maintenance.dispose();
		}
	});
});
