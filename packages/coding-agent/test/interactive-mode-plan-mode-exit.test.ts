/**
 * Exiting plan mode mid-stream aborts the in-flight turn (#9699), and `/plan` cycles
 * plan → plan_paused → none so mode-gated commands such as `/goal` unblock.
 */
import { describe, expect, it, vi } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode plan mode exit", () => {
	let streamFn: StreamFn | undefined;
	const h = useModeHarness({
		eventBus: true,
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: {
			streamFn: (...args) => {
				if (!streamFn) throw new Error("No test stream configured");
				return streamFn(...args);
			},
		},
	});

	it("aborts the in-flight turn when exited mid-stream (#9699)", async () => {
		const { mode, session } = h;
		const started = Promise.withResolvers<void>();
		let abortReason: unknown;
		streamFn = (_model, _context, options) => {
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				options?.signal?.addEventListener(
					"abort",
					() => {
						abortReason = options.signal?.reason;
						stream.push({ type: "error", reason: "aborted", error: createAssistantMessage("Aborted") });
					},
					{ once: true },
				);
				started.resolve();
			});
			return stream;
		};

		await mode.handlePlanModeCommand();
		const prompt = session.prompt("Investigate and plan");
		await started.promise;
		expect(session.isStreaming).toBe(true);

		await mode.handlePlanModeCommand();
		await prompt;

		expect(mode.planModeEnabled).toBe(false);
		expect(session.isStreaming).toBe(false);
		expect(session.getPlanModeState()).toBeUndefined();
		expect(abortReason).toBe(USER_INTERRUPT_LABEL);
	});

	it("cycles plan → paused → none, and a later /plan starts fresh rather than re-entering", async () => {
		const states: unknown[] = [];
		for (let i = 0; i < 3; i++) {
			await h.mode.handlePlanModeCommand();
			states.push([
				h.mode.planModeEnabled,
				h.mode.planModePaused,
				h.session.sessionManager.buildSessionContext().mode,
			]);
		}
		expect(states).toEqual([
			[true, false, "plan"],
			[false, true, "plan_paused"],
			[false, false, "none"],
		]);

		await h.mode.handlePlanModeCommand();
		expect(h.mode.planModeEnabled).toBe(true);
		// A fresh /plan after a full exit reads as a first entry, not a resume.
		expect(h.session.getPlanModeState()?.reentry).toBe(false);
	});

	it("allows /plan to pause an active plan mode after plan.enabled is disabled", async () => {
		await h.mode.handlePlanModeCommand();
		cfgPlanEnabled.set(h.session.settings, false);
		vi.spyOn(h.mode, "showHookConfirm").mockResolvedValue(true);

		await h.mode.handlePlanModeCommand();

		expect(h.mode.planModeEnabled).toBe(false);
		expect(h.mode.planModePaused).toBe(true);
	});
});
