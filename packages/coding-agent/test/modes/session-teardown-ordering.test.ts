import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	Extension,
	ExtensionAPI,
	PlanReviewResolvedEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as runStatus from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { createModeHarness, type ModeHarness } from "../helpers/tcodingagen19";
import { useControllerEnv } from "../helpers/ucodingagen14";

useControllerEnv();

beforeAll(() => initTheme());
beforeEach(() => {
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

async function createModeWithExtension(on: (pi: ExtensionAPI) => void): Promise<ModeHarness> {
	let extension: Extension | undefined;
	const runtime = new ExtensionRuntime();
	const h = await createModeHarness({
		startTerminal: true,
		setup: async ({ dir }) => {
			extension = await loadExtensionFromFactory(on, dir, new EventBus(), runtime, "test-extension");
		},
		session: ({ dir, modelRegistry, sessionManager }) => ({
			extensionRunner: new ExtensionRunner([extension!], runtime, dir, sessionManager, modelRegistry),
			settings: Settings.isolated({ "startup.quiet": true }),
		}),
	});
	await h.mode.init({ suppressWelcomeIntro: true });
	return h;
}

describe("session teardown ordering", () => {
	it("clears terminal progress, OSC 7501 status, and background compaction on session replacement", async () => {
		const h = await createModeHarness();
		try {
			const setTerminalProgressSpy = spyOn(h.mode, "setTerminalProgress");
			const setRunStatusSpy = spyOn(runStatus, "setRunStatus");
			const prevTermProgram = Bun.env.TERM_PROGRAM;
			Bun.env.TERM_PROGRAM = "tern";
			try {
				h.mode.eventController.reconcileMainRun(true);
				expect(setTerminalProgressSpy).toHaveBeenCalledWith(true);
				expect(setRunStatusSpy).toHaveBeenLastCalledWith({ state: "working" });
			} finally {
				if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
				else Bun.env.TERM_PROGRAM = prevTermProgram;
			}
			h.mode.hud.status.background.run.set({ label: "Compacting", startedAt: Date.now() });

			h.mode.clearTransientSessionUi({ sessionReplaced: true });

			expect(setTerminalProgressSpy).toHaveBeenLastCalledWith(false);
			expect(setRunStatusSpy).toHaveBeenLastCalledWith({ state: "idle" });
			expect(h.mode.hud.status.background.run()).toBeUndefined();
		} finally {
			await h.dispose();
		}
	});

	it("preserves a focused running subagent's terminal progress and run status on non-replacement clearTransientSessionUi", async () => {
		const h = await createModeHarness();
		try {
			const setTerminalProgressSpy = spyOn(h.mode, "setTerminalProgress");
			const setRunStatusSpy = spyOn(runStatus, "setRunStatus");
			const subagentView = {
				isStreaming: true,
				isCompacting: false,
				runStartedAt: Date.now(),
				messages: [],
			} as unknown as typeof h.mode.viewSession;
			Object.defineProperty(h.mode, "viewSession", { configurable: true, get: () => subagentView });

			const prevTermProgram = Bun.env.TERM_PROGRAM;
			Bun.env.TERM_PROGRAM = "tern";
			try {
				h.mode.eventController.retargetView(subagentView, true);
				expect(setTerminalProgressSpy).toHaveBeenCalledWith(true);
			} finally {
				if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
				else Bun.env.TERM_PROGRAM = prevTermProgram;
			}

			setTerminalProgressSpy.mockClear();
			setRunStatusSpy.mockClear();

			h.mode.clearTransientSessionUi();

			expect(setRunStatusSpy).not.toHaveBeenCalledWith({ state: "idle" });
			expect(setTerminalProgressSpy).not.toHaveBeenCalledWith(false);
		} finally {
			await h.dispose();
		}
	});

	it("accepted /new drops outgoing extension terminal input listeners and widgets while preserving session_switch-registered ones", async () => {
		const oldSeen: string[] = [];
		const newSeen: string[] = [];
		const h = await createModeWithExtension(pi => {
			pi.on("session_start", (_event, ctx) => {
				ctx.ui.setWidget("stale", ["stale-line"]);
				ctx.ui.setWidget("replaced", ["old-replaced"]);
				ctx.ui.onTerminalInput(data => {
					oldSeen.push(data);
					return undefined;
				});
			});
			pi.on("session_switch", (_event, ctx) => {
				ctx.ui.setWidget("replaced", ["new-replaced"]);
				ctx.ui.setWidget("fresh", ["fresh-line"]);
				ctx.ui.onTerminalInput(data => {
					newSeen.push(data);
					return undefined;
				});
			});
		});
		try {
			h.term.type("a");
			expect(oldSeen).toEqual(["a"]);
			expect(h.mode.hud.widgets.above().map(entry => entry.key)).toEqual(["stale", "replaced"]);

			await h.mode.handleClearCommand();

			const widgets = h.mode.hud.widgets.above();
			expect(widgets.map(entry => [entry.key, entry.content])).toEqual([
				["replaced", ["new-replaced"]],
				["fresh", ["fresh-line"]],
			]);

			oldSeen.length = 0;
			newSeen.length = 0;
			h.term.type("b");
			expect(oldSeen).toEqual([]);
			expect(newSeen).toEqual(["b"]);
		} finally {
			await h.dispose();
		}
	});

	it("dismisses a Plan Review on ctx.reload instead of letting Enter approve it without its input guard", async () => {
		const guarded = Promise.withResolvers<string>();
		const reload = Promise.withResolvers<void>();
		const resolved = Promise.withResolvers<PlanReviewResolvedEvent>();
		const h = await createModeWithExtension(pi => {
			pi.on("plan_review_requested", (event, ctx) => {
				ctx.ui.onTerminalInput(() => {
					if (ctx.getPendingPlanReview()?.reviewId !== event.reviewId) return;
					guarded.resolve(event.reviewId);
					return { consume: true };
				});
			});
			pi.on("plan_review_resolved", event => resolved.resolve(event));
			pi.registerCommand("rl", {
				description: "Reload with a Plan Review open",
				handler: async (_args, ctx) => {
					await ctx.openPlanReview();
					await reload.promise;
					await ctx.reload();
				},
			});
		});
		try {
			h.authStorage.keys.setRuntime("anthropic", "test-key");
			const manager = h.session.sessionManager;
			await manager.ensureOnDisk();
			await h.mode.handlePlanModeCommand();
			const planPath = resolveLocalUrlToPath("local://test-plan.md", {
				getArtifactsDir: () => manager.getArtifactsDir(),
				getSessionId: () => manager.getSessionId(),
			});
			await Bun.write(planPath, "# Test\n\nCreate a file.");
			const prompt = spyOn(h.session, "prompt").mockResolvedValue(undefined as never);

			const runner = h.session.extensionRunner!;
			const running = runner.getCommand("rl")!.handler("", runner.createCommandContext());
			await h.term.waitFor(rows => rows.some(row => row.includes("Approve and execute")), 2000);
			h.term.press("enter");
			const reviewId = await guarded.promise;

			reload.resolve();
			await running;
			h.term.press("enter");

			expect(await resolved.promise).toMatchObject({ reviewId, choice: undefined, by: "local" });
			await h.term.waitFor(rows => !rows.some(row => row.includes("Approve and execute")));
			expect(prompt).not.toHaveBeenCalled();
		} finally {
			reload.resolve();
			await h.dispose();
		}
	});

	it("vetoed /new preserves outgoing widgets, terminal input listeners, and working row", async () => {
		const oldSeen: string[] = [];
		const h = await createModeWithExtension(pi => {
			pi.on("session_start", (_event, ctx) => {
				ctx.ui.setWidget("keep-me", ["kept-line"]);
				ctx.ui.onTerminalInput(data => {
					oldSeen.push(data);
					return undefined;
				});
			});
			pi.on("session_before_switch", () => ({ cancel: true }));
		});
		try {
			h.mode.showWorking("turn", { label: "Working…", startedAt: Date.now() });

			await h.mode.handleClearCommand();

			expect(h.mode.hud.widgets.above().map(entry => entry.key)).toEqual(["keep-me"]);
			expect(h.mode.working).toBe("turn");
			h.term.type("z");
			expect(oldSeen).toEqual(["z"]);
		} finally {
			await h.dispose();
		}
	});

	it("/resume invalidates pending subagent focus, loads the resumed transcript, and clears outgoing listeners and widgets", async () => {
		const oldSeen: string[] = [];
		const h = await createModeWithExtension(pi => {
			pi.on("session_start", (_event, ctx) => {
				ctx.ui.setWidget("outgoing", ["outgoing-line"]);
				ctx.ui.onTerminalInput(data => {
					oldSeen.push(data);
					return undefined;
				});
			});
		});
		try {
			h.authStorage.keys.setRuntime("anthropic", "test-key");
			let targetPath: string;
			const targetManager = SessionManager.create(h.dir, path.join(h.dir, "sessions"));
			try {
				targetManager.appendMessage({ role: "user", content: "saved session", timestamp: Date.now() });
				targetManager.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: "saved reply" }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				});
				await targetManager.flush();
				const file = targetManager.getSessionFile();
				if (!file) throw new Error("Expected saved session file path");
				targetPath = file;
			} finally {
				await targetManager.close();
			}
			expect(await Bun.file(targetPath).exists()).toBe(true);

			const { promise: revivePromise, resolve: resolveRevive } = Promise.withResolvers<typeof h.session>();
			spyOn(AgentLifecycleManager.global(), "ensureLive").mockImplementation(() => revivePromise);
			const pendingFocus = h.mode.focusAgentSession("subagent-1");
			expect(h.mode.focusedAgentId).toBeUndefined();

			await h.mode.handleResumeSession(targetPath);
			resolveRevive(h.session);
			await pendingFocus;

			expect(h.mode.focusedAgentId).toBeUndefined();
			expect(h.session.messages.map(m => m.role)).toEqual(["user", "assistant"]);
			expect(h.mode.hud.widgets.above()).toEqual([]);
			h.term.type("x");
			expect(oldSeen).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("clears widgets and listeners registered during session_before_switch and across back-to-back /new transitions", async () => {
		const beforeSwitchSeen: string[] = [];
		const switchSeen: Array<{ gen: number; data: string }> = [];
		let switchGen = 0;
		const h = await createModeWithExtension(pi => {
			pi.on("session_before_switch", (_event, ctx) => {
				ctx.ui.setWidget("before-switch-leak", ["leaked"]);
				ctx.ui.onTerminalInput(data => {
					beforeSwitchSeen.push(data);
					return undefined;
				});
			});
			pi.on("session_switch", (_event, ctx) => {
				const gen = ++switchGen;
				ctx.ui.setWidget(`gen-${gen}`, [`gen-${gen}`]);
				ctx.ui.onTerminalInput(data => {
					switchSeen.push({ gen, data });
					return undefined;
				});
			});
		});
		try {
			await h.mode.handleClearCommand();
			await h.mode.handleClearCommand();

			expect(h.mode.hud.widgets.above().map(entry => entry.key)).toEqual(["gen-2"]);
			h.term.type("k");
			expect(beforeSwitchSeen).toEqual([]);
			expect(switchSeen).toEqual([{ gen: 2, data: "k" }]);
		} finally {
			await h.dispose();
		}
	});

	it("does not re-enable terminal progress on clearTransientSessionUi after idle handoff auto_compaction_end", async () => {
		const h = await createModeHarness();
		const prevTermProgram = Bun.env.TERM_PROGRAM;
		Bun.env.TERM_PROGRAM = "tern";
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			const setTerminalProgressSpy = spyOn(h.mode, "setTerminalProgress");
			const listeners: Array<(event: Parameters<Parameters<typeof h.session.subscribe>[0]>[0]) => void> = [];
			const origSubscribe = h.session.subscribe.bind(h.session);
			spyOn(h.session, "subscribe").mockImplementation(listener => {
				listeners.push(listener);
				return origSubscribe(listener);
			});
			h.mode.eventController.subscribeToAgent();
			Object.defineProperty(h.session, "isCompacting", { configurable: true, get: () => true });

			for (const listener of listeners) {
				listener({ type: "auto_compaction_start", reason: "idle", action: "handoff" });
			}
			expect(setTerminalProgressSpy).toHaveBeenLastCalledWith(true);

			for (const listener of listeners) {
				listener({
					type: "auto_compaction_end",
					result: undefined,
					aborted: false,
					willRetry: false,
					action: "handoff",
				});
			}
			expect(setTerminalProgressSpy).toHaveBeenLastCalledWith(false);
			setTerminalProgressSpy.mockClear();
			h.mode.clearTransientSessionUi();

			expect(setTerminalProgressSpy).not.toHaveBeenCalledWith(true);
			await h.mode.eventController.runSerialized(async () => {});
		} finally {
			if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
			else Bun.env.TERM_PROGRAM = prevTermProgram;
			await h.dispose();
		}
	});

	it("clears turn working row when optimistic /skill: preflight cancels before a turn starts", async () => {
		const h = await createModeHarness();
		try {
			h.mode.renderOptimisticSkillMessage({
				role: "custom",
				customType: "skill-prompt",
				content: "skill content",
				display: true,
				timestamp: Date.now(),
			});
			expect(h.mode.working).toBe("turn");

			h.mode.clearOptimisticSkillMessage();

			expect(h.mode.working).toBeUndefined();
			expect(h.mode.hud.status.row()).toBeUndefined();
		} finally {
			await h.dispose();
		}
	});

	it("restores turn working row when maintenance working row clears mid-turn", async () => {
		const h = await createModeHarness();
		try {
			Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => true });
			h.mode.showWorking("maintenance", { label: "Running hook…", startedAt: Date.now() });
			expect(h.mode.working).toBe("maintenance");

			h.mode.clearWorking("maintenance");

			expect(h.mode.working).toBe("turn");
		} finally {
			await h.dispose();
		}
	});

	it("restores outgoing widgets and terminal input listeners when switchSession fails late and rolls back", async () => {
		const oldSeen: string[] = [];
		const newSeen: string[] = [];
		const h = await createModeWithExtension(pi => {
			pi.on("session_start", (_event, ctx) => {
				ctx.ui.setWidget("outgoing", ["outgoing-line"]);
				ctx.ui.onTerminalInput(data => {
					oldSeen.push(data);
					return undefined;
				});
			});
			pi.on("session_switch", (_event, ctx) => {
				ctx.ui.setWidget("incoming", ["incoming-line"]);
				ctx.ui.onTerminalInput(data => {
					newSeen.push(data);
					return undefined;
				});
			});
		});
		try {
			h.authStorage.keys.setRuntime("anthropic", "test-key");
			let targetPath: string;
			const targetManager = SessionManager.create(h.dir, path.join(h.dir, "sessions"));
			try {
				targetManager.appendMessage({ role: "user", content: "target message", timestamp: Date.now() });
				await targetManager.flush();
				const file = targetManager.getSessionFile();
				if (!file) throw new Error("Expected saved session file path");
				targetPath = file;
			} finally {
				await targetManager.close();
			}

			spyOn(h.session.sessionManager, "commitSessionClaim").mockImplementationOnce(() => {
				throw new Error("late switch failure");
			});

			await expect(h.session.switchSession(targetPath)).rejects.toThrow("late switch failure");

			expect(h.mode.hud.widgets.above().map(entry => entry.key)).toEqual(["outgoing"]);
			h.term.type("z");
			expect(oldSeen).toEqual(["z"]);
			expect(newSeen).toEqual([]);
		} finally {
			await h.dispose();
		}
	});

	it("preserves collab guest mirrored run status on same-session clearTransientSessionUi", async () => {
		const h = await createModeHarness();
		const prevTermProgram = Bun.env.TERM_PROGRAM;
		Bun.env.TERM_PROGRAM = "tern";
		try {
			await h.mode.init({ suppressWelcomeIntro: true });
			const guest = new CollabGuestLink(h.mode);
			h.mode.setCollabGuest(guest);
			const setTerminalProgressSpy = spyOn(h.mode, "setTerminalProgress");
			const setRunStatusSpy = spyOn(runStatus, "setRunStatus");

			await h.mode.eventController.dispatchMainEvent({ type: "agent_start" });
			expect(setTerminalProgressSpy).toHaveBeenLastCalledWith(true);

			await h.mode.eventController.dispatchMainEvent({
				type: "auto_compaction_start",
				reason: "idle",
				action: "handoff",
			});
			await h.mode.eventController.dispatchMainEvent({
				type: "auto_compaction_end",
				result: undefined,
				aborted: false,
				willRetry: false,
				action: "handoff",
			});

			setTerminalProgressSpy.mockClear();
			setRunStatusSpy.mockClear();
			h.mode.clearTransientSessionUi();

			expect(setTerminalProgressSpy).not.toHaveBeenCalledWith(false);
			expect(setRunStatusSpy).not.toHaveBeenCalledWith({ state: "idle" });
		} finally {
			if (prevTermProgram === undefined) delete Bun.env.TERM_PROGRAM;
			else Bun.env.TERM_PROGRAM = prevTermProgram;
			await h.dispose();
		}
	});
});
