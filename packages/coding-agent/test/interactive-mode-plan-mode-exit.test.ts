/**
 * Exiting plan mode mid-stream aborts the in-flight turn (#9699).
 * `/plan` turns plan mode fully off without approving the draft.
 */
import { describe, expect, it, vi } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useModeHarness } from "./helpers/tcodingagen19";
import { key, sendKey } from "./ui/composer/harness";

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

	it("restores a stashed draft after a local /plan exit", async () => {
		const { mode } = h;
		await mode.init({ suppressWelcomeIntro: true });
		await mode.handlePlanModeCommand();
		mode.composer.setText("saved draft");
		sendKey(mode.composer.node, mode.composer.field, key("\x13"));
		mode.composer.setText("/plan exit");
		mode.composer.setText(""); // Enter detaches the submitted text before onSubmit.

		await mode.composer.onSubmit?.("/plan exit", ["/plan exit"]);

		expect(mode.planModeEnabled).toBe(false);
		expect(mode.composer.text()).toBe("saved draft");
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

	it("exits in one toggle and starts a fresh plan on the next toggle", async () => {
		const { mode, session } = h;
		const { sessionManager } = session;
		await mode.handlePlanModeCommand();
		expect(sessionManager.buildSessionContext().mode).toBe("plan");

		await mode.handlePlanModeCommand();
		expect(sessionManager.buildSessionContext().mode).toBe("none");
		expect(session.getPlanModeState()).toBeUndefined();

		await mode.handlePlanModeCommand();
		expect(sessionManager.buildSessionContext().mode).toBe("plan");
		expect(session.getPlanModeState()?.reentry).toBe(false);
	});

	it("allows /plan to exit an active plan mode after plan.enabled is disabled", async () => {
		await h.mode.handlePlanModeCommand();
		cfgPlanEnabled.set(h.session.settings, false);
		vi.spyOn(h.mode, "showHookConfirm").mockResolvedValue(true);

		await h.mode.handlePlanModeCommand();

		expect(h.mode.planModeEnabled).toBe(false);
		expect(h.session.sessionManager.buildSessionContext().mode).toBe("none");
	});
});
