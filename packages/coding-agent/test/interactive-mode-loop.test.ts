import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { settings, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import * as loopCondition from "@oh-my-pi/pi-coding-agent/modes/loop-condition";
import type { LoopConditionVerdict } from "@oh-my-pi/pi-coding-agent/modes/loop-condition";
import { cfgLoopMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { refuseFirstPreparation } from "../../agent/test/helpers";
import { recordedUserMessages } from "./helpers/queued-message-fixtures";
import { createModeHarness, useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode loop auto-submit", () => {
	const harness = useModeHarness({}, "all");
	let mode: InteractiveMode;
	let session: AgentSession;
	let pendingInput: Promise<SubmittedUserInput> | undefined;
	/** Session activity flags the loop gate reads; every test starts idle. */
	const busy = { isCompacting: false, isStreaming: false, hasPostPromptWork: false, isRunActive: false };

	beforeAll(async () => {
		({ mode, session } = harness);
		const filePath = path.join(harness.dir, "recap.md");
		await Bun.write(filePath, "---\nname: recap\n---\nSummarize recent changes.\n");
		mode.skillCommands.set("skill:recap", {
			name: "recap",
			description: "",
			filePath,
			baseDir: harness.dir,
			source: "test",
		});
	});

	beforeEach(() => {
		vi.useFakeTimers();
		cfgLoopMode.set(settings, "prompt");
		vi.spyOn(mode, "addMessageToChat").mockReturnValue([]);
		vi.spyOn(mode, "ensureWorkingRow").mockImplementation(() => {});
		for (const key in busy) {
			busy[key as keyof typeof busy] = false;
			Object.defineProperty(session, key, { configurable: true, get: () => busy[key as keyof typeof busy] });
		}
	});

	afterEach(async () => {
		mode.disableLoopMode("Loop mode disabled.");
		mode.cancelPendingSubmission();
		mode.composer.setDraft("");
		mode.onInputCallback?.({ text: "", cancelled: true, started: false });
		await pendingInput;
		pendingInput = undefined;
		mode.vibeModeEnabled = false;
		for (const key in busy) Reflect.deleteProperty(session, key);
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	/** Enables the loop (with `prompt`, when given) and collects what `getUserInput` resolves. */
	function armLoop(prompt?: string): SubmittedUserInput[] {
		const resolved: SubmittedUserInput[] = [];
		mode.loopModeEnabled = true;
		if (prompt !== undefined) mode.loopPrompt = prompt;
		pendingInput = mode.getUserInput();
		void pendingInput.then(input => resolved.push(input));
		return resolved;
	}

	/** Fires the loop timer and drains the follow-up microtasks. */
	async function tick(ms = 800): Promise<void> {
		vi.advanceTimersByTime(ms);
		for (let i = 0; i < 3; i++) await Promise.resolve();
	}

	function stubCondition(verdict: LoopConditionVerdict, command = "test -f GO") {
		mode.loopCondition = { command, until: false };
		return vi.spyOn(loopCondition, "evaluateLoopCondition").mockResolvedValue(verdict);
	}

	/** A condition that stays in flight until the returned `pending` settles. */
	function inFlightCondition() {
		const pending = Promise.withResolvers<LoopConditionVerdict>();
		let signal: AbortSignal | undefined;
		vi.spyOn(loopCondition, "evaluateLoopCondition").mockImplementation(async (_condition, options) => {
			signal = options.signal;
			return await pending.promise;
		});
		mode.loopCondition = { command: "sleep 30", until: false };
		return { pending, aborted: () => signal?.aborted };
	}

	function expectResetLoopDisabled(resolved: SubmittedUserInput[], showStatus: unknown): void {
		expect(resolved).toHaveLength(0);
		expect(mode.loopModeEnabled).toBe(false);
		expect(mode.loopPrompt).toBeUndefined();
		expect(showStatus).toHaveBeenCalledWith("Exit vibe mode before using reset loops. Loop mode disabled.");
	}

	// A paused run (`agent_pause` while background work holds it open) is not the
	// end of an iteration: neither the condition nor the budget runs until it ends.
	it.each(["isCompacting", "hasPostPromptWork", "isRunActive"] as const)(
		"holds the next iteration, its condition, and its budget while %s",
		async flag => {
			busy[flag] = true;
			const evaluate = stubCondition({ kind: "continue" });
			const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
			mode.loopLimit = { ...limit };
			const resolved = armLoop("check progress");

			await tick();
			expect(resolved).toHaveLength(0);
			expect(evaluate).not.toHaveBeenCalled();
			expect(mode.loopLimit).toEqual(limit);

			busy[flag] = false;
			await tick();
			expect(evaluate.mock.calls.map(call => call[0])).toEqual([{ command: "test -f GO", until: false }]);
			expect(mode.loopLimit).toEqual({ ...limit, remaining: 2 });
			expect(resolved.map(input => input.text)).toEqual(["check progress"]);
			expect(mode.loopModeEnabled).toBe(true);
		},
	);

	it("holds the next iteration while the composer has a draft, then submits once it empties", async () => {
		const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
		mode.loopLimit = { ...limit };
		const resolved = armLoop("check progress");
		mode.composer.setDraft("half-typed message");

		await tick();
		await tick();
		expect(resolved).toHaveLength(0);
		expect(mode.composer.text()).toBe("half-typed message");
		expect(mode.loopLimit).toEqual(limit);

		mode.composer.setDraft("");
		await tick();
		expect(resolved.map(input => input.text)).toEqual(["check progress"]);
		expect(mode.loopLimit).toEqual({ ...limit, remaining: 2 });
	});

	it("ends a loop whose time limit passed while the composer held a draft, keeping the draft", async () => {
		mode.loopLimit = { kind: "duration", durationMs: 60_000, deadlineMs: Date.now() - 1 };
		const resolved = armLoop("check progress");
		mode.composer.setDraft("half-typed message");

		await tick();
		expect(resolved).toHaveLength(0);
		expect(mode.loopModeEnabled).toBe(false);
		expect(mode.composer.text()).toBe("half-typed message");
	});

	it("holds the next iteration for an image-only draft and resumes once its chip is deleted", async () => {
		const resolved = armLoop("check progress");
		mode.composer.attachImage({ type: "image", mimeType: "image/png", data: "AAAA" });

		await tick();
		expect(resolved).toHaveLength(0);

		mode.composer.field.fieldSelection!.anchor = 0;
		mode.composer.setCursor(mode.composer.text().length);
		mode.composer.cutSelection();
		await tick();
		expect(resolved.map(input => input.text)).toEqual(["check progress"]);
	});

	it("does not recompact when a compact loop turn starts another prompt before resubmitting", async () => {
		cfgLoopMode.set(settings, "compact");
		const compact = vi.spyOn(mode, "handleCompactCommand").mockImplementation(async () => {
			busy.isStreaming = true;
			return "ok";
		});
		const resolved = armLoop("repeat after compact");

		await tick();
		expect(compact).toHaveBeenCalledTimes(1);
		expect(resolved).toHaveLength(0);

		busy.isStreaming = false;
		await tick();
		expect(compact).toHaveBeenCalledTimes(1);
		expect(resolved.map(input => input.text)).toEqual(["repeat after compact"]);
	});

	it("disables reset loops when vibe blocks the session transition", async () => {
		cfgLoopMode.set(settings, "reset");
		mode.vibeModeEnabled = true;
		const showStatus = vi.spyOn(mode, "showStatus");
		const resolved = armLoop("do not resubmit");

		await tick();
		expectResetLoopDisabled(resolved, showStatus);
	});

	it("reports waiting, running, paused, resumed, and disabled loop states", async () => {
		const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
		await mode.handleLoopCommand("3");
		expect(mode.statusLine.facts().loop).toEqual({ state: "waiting", limit });
		const steps: [() => void, "running" | "paused"][] = [
			[() => mode.setLoopPrompt("repeat this"), "running"],
			[() => mode.pauseLoop(), "paused"],
			[() => mode.setLoopPrompt("resume this"), "running"],
		];
		for (const [step, state] of steps) {
			step();
			expect(mode.statusLine.facts().loop).toEqual({ state, limit });
		}
		mode.disableLoopMode();
		expect(mode.statusLine.facts().loop).toBeUndefined();
	});

	it("replaces an active loop's prompt with /loop <prompt>; a bare /loop turns it off", async () => {
		await mode.handleLoopCommand("3");
		mode.setLoopPrompt("first body");
		expect(await mode.handleLoopCommand("second body")).toBe("second body");
		expect(mode.loopModeEnabled).toBe(true);
		expect(mode.loopPrompt).toBe("second body");
		expect(await mode.handleLoopCommand("")).toBeUndefined();
		expect(mode.loopModeEnabled).toBe(false);
	});

	describe("continue condition", () => {
		// A halted iteration never ran, so `/loop 3 --until ...` keeps all 3 remaining.
		it("disables the loop without submitting or spending budget when the condition halts", async () => {
			const message = "Loop condition `bun test` is now satisfied. Loop mode disabled.";
			stubCondition({ kind: "halt", message }, "bun test");
			const showStatus = vi.spyOn(mode, "showStatus");
			const limit = { kind: "iterations", initial: 3, remaining: 3 } as const;
			mode.loopLimit = { ...limit };
			const observed = mode.loopLimit;
			const resolved = armLoop("fix the tests");

			await tick();
			expect(resolved).toHaveLength(0);
			expect(mode.loopModeEnabled).toBe(false);
			expect(showStatus).toHaveBeenCalledWith(message);
			expect(observed).toEqual(limit);
		});

		// Esc between iterations kills the condition and skips the iteration without
		// tearing down loop mode; the late verdict must not resurrect it.
		it("aborts an in-flight condition on pause and ignores its late verdict", async () => {
			const { pending, aborted } = inFlightCondition();
			const resolved = armLoop("keep going");
			await tick();
			expect(aborted()).toBe(false);

			mode.pauseLoop();
			expect(aborted()).toBe(true);
			expect(mode.loopModeEnabled).toBe(true);
			expect(mode.loopModePaused).toBe(true);

			pending.resolve({ kind: "continue" });
			await tick(0);
			expect(resolved).toHaveLength(0);
			expect(mode.loopModeEnabled).toBe(true);
		});

		// A manual submit supersedes the gate even when it repeats the loop prompt;
		// otherwise a `sleep 30`-style condition keeps running beside the new turn.
		it.each(["a different manual prompt", "keep going"])(
			"aborts an in-flight condition when a manual prompt (%s) supersedes it",
			async manual => {
				const { aborted } = inFlightCondition();
				armLoop("keep going");
				await tick();
				expect(aborted()).toBe(false);

				mode.setLoopPrompt(manual);
				expect(aborted()).toBe(true);
			},
		);

		// The pre-gate vibe guard is stale once the condition is awaiting; the loop
		// must disable on the entering /vibe transition, settled or still activating.
		it.each([
			["after /vibe settles", true],
			["while /vibe tool activation is in flight", false],
		])("disables a reset loop when the condition resolves %s", async (_label, vibeSettles) => {
			cfgLoopMode.set(settings, "reset");
			const { pending } = inFlightCondition();
			const clear = vi.spyOn(mode, "handleClearCommand");
			const showStatus = vi.spyOn(mode, "showStatus");
			const vibeGate = Promise.withResolvers<void>();
			if (vibeSettles) vibeGate.resolve();
			vi.spyOn(session, "activateVibeTools").mockImplementation(() => vibeGate.promise);
			const resolved = armLoop("reset me");
			await tick();

			const vibeEnter = mode.handleVibeModeCommand();
			if (vibeSettles) await vibeEnter;
			else await tick(0);
			expect(mode.vibeModeEnabled).toBe(vibeSettles);

			pending.resolve({ kind: "continue" });
			await tick(0);
			expect(clear).not.toHaveBeenCalled();
			expectResetLoopDisabled(resolved, showStatus);

			vibeGate.resolve();
			await vibeEnter;
			expect(mode.vibeModeEnabled).toBe(true);
		});
	});

	it("resubmits a /skill: prompt dispatched inline by the submit handler", async () => {
		new InputController(mode).setupEditorSubmitHandler();
		const promptCustomMessage = vi.spyOn(session, "promptCustomMessage").mockResolvedValue(true);
		mode.disableLoopMode();
		const resolved = armLoop();

		await mode.composer.onSubmit?.("/skill:recap go", ["/skill:recap go"]);
		expect(promptCustomMessage).toHaveBeenCalledTimes(1);
		expect(mode.loopPrompt).toBe("/skill:recap go");
		expect(resolved).toHaveLength(0);

		await tick();
		expect(resolved.map(input => input.text)).toEqual(["/skill:recap go"]);
	});

	// A plain loop prompt paints an optimistic user row; a skill's row comes from
	// the dispatched custom message instead.
	it.each([
		["/skill:recap go", 0],
		["repeat this", 1],
	])("paints the right optimistic user rows when resubmitting %s", async (prompt, rows) => {
		const resolved = armLoop(prompt);

		await tick();
		expect(resolved.map(input => input.text)).toEqual([prompt]);
		expect(mode.addMessageToChat).toHaveBeenCalledTimes(rows);
	});
});

describe("interactive loop origin release authority", () => {
	it("keeps a refused cohort withheld when the interactive loop submits its next prompt", async () => {
		const retained = "retained before automatic loop prompt";
		const marker = "LOOP-ORIGIN-PROMPT";
		const mock = createMockModel({ handler: { content: ["answered"] } });
		const harness = await createModeHarness({
			agent: { streamFn: mock.stream, convertToLlm },
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			session: () => ({ settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }) }),
		});
		const { mode, session } = harness;
		try {
			await session.prompt("seed");
			refuseFirstPreparation(session.agent, new RangeError("queued task refused"));
			await session.followUp(retained, undefined, { origin: "outside" });
			await session.waitForIdle();
			expect(recordedUserMessages(session.messages, retained)).toBe(0);

			cfgLoopMode.set(settings, "prompt");
			vi.useFakeTimers();
			mode.loopModeEnabled = true;
			mode.loopPrompt = marker;
			const pendingInput = mode.getUserInput();
			vi.advanceTimersByTime(800);
			const input = await pendingInput;
			vi.useRealTimers();
			mode.disableLoopMode();
			await submitInteractiveInput(mode, session, input);
			await session.waitForIdle();

			// The loop's prompt is inside input: the standing refusal holds it with the retained input.
			const carries = (messages: unknown) => JSON.stringify(messages).includes(marker);
			expect(input.origin).toBe("inside");
			expect(mock.calls.some(call => carries(call.context.messages))).toBe(false);
			expect(recordedUserMessages(session.messages, marker)).toBe(0);
			expect(recordedUserMessages(session.messages, retained)).toBe(0);
			const callsBefore = mock.calls.length;
			await session.followUp("later explicit request", undefined, { origin: "outside" });
			await session.waitForIdle();
			// The explicit request carries the held loop prompt exactly once, behind the held input.
			const carriers = mock.calls.slice(callsBefore).filter(call => carries(call.context.messages));
			expect(carriers).toHaveLength(1);
			const sent = JSON.stringify(carriers[0]!.context.messages);
			expect(sent.split(marker).length - 1).toBe(1);
			expect(sent.indexOf(retained)).toBeGreaterThanOrEqual(0);
			expect(sent.indexOf(retained)).toBeLessThan(sent.indexOf(marker));
			expect(recordedUserMessages(session.messages, marker)).toBe(1);
			expect(recordedUserMessages(session.messages, retained)).toBe(1);
			expect(session.agent.hasQueuedMessages()).toBe(false);
		} finally {
			vi.useRealTimers();
			await harness.dispose();
		}
	});
});
