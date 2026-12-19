import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentOptions } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createModeHarness } from "./helpers/tcodingagen19";

it("pauses an armed loop after a terminal provider error instead of duplicating its @file attachment", async () => {
	const model = createMockModel({
		responses: [
			{
				content: [],
				stopReason: "error",
				errorMessage: "This request would exceed your account's rate limit. Please try again later.",
			},
		],
	});
	const { mode, session, dir, ...h } = await createModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", convertToLlm, streamFn: model.stream },
		session: () => ({
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
		}),
	});
	let pendingInput: Promise<SubmittedUserInput> | undefined;
	try {
		await mode.init({ suppressWelcomeIntro: true });
		await Bun.write(path.join(dir, "task.md"), "Implement the task.\n");
		mode.loopModeEnabled = true;
		mode.loopPrompt = "@task.md";
		await session.prompt("@task.md");
		await session.waitForIdle();

		vi.useFakeTimers();
		const submitted: SubmittedUserInput[] = [];
		pendingInput = mode.getUserInput();
		void pendingInput.then(input => submitted.push(input));
		vi.advanceTimersByTime(800);
		await Promise.resolve();
		await Promise.resolve();
		expect(submitted).toHaveLength(0);
		expect(mode.loopModePaused).toBe(true);
		expect(mode.loopPrompt).toBeUndefined();
		const mentions = session.sessionManager
			.getBranch()
			.filter(entry => entry.type === "message" && entry.message.role === "fileMention");
		expect(mentions).toHaveLength(1);
	} finally {
		mode.disableLoopMode();
		mode.onInputCallback?.({ text: "", cancelled: true, started: false });
		await pendingInput;
		vi.useRealTimers();
		await h.dispose();
	}
});

// Failure mode: the loop's timer resubmits its prompt after a refused iteration, so the prompt hold keeps the loop body
// and the next explicit request carries it a second time.
it("drops the loop's next iteration after a refused run instead of keeping it for the next request", async () => {
	const LOOP_BODY = "Run the loop body";
	const refusal = new RangeError("memory withdrawn before the request");
	const done = createMockModel({ handler: () => ({ content: ["ok"] }) });
	const requests: Context[] = [];
	const streamFn: NonNullable<AgentOptions["streamFn"]> = (model, context, options) => {
		requests.push(context);
		if (requests.length > 1) return done.stream(model, context, options);
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			options?.onDispatchRefusal?.(refusal);
			stream.fail(refusal);
		});
		return stream;
	};
	const { mode, session, ...h } = await createModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", convertToLlm, streamFn },
		session: () => ({
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "todo.enabled": false }),
		}),
	});
	let pendingInput: Promise<SubmittedUserInput> | undefined;
	try {
		await mode.init({ suppressWelcomeIntro: true });
		mode.loopModeEnabled = true;
		mode.loopPrompt = LOOP_BODY;
		await session.prompt(LOOP_BODY);
		await session.waitForIdle();

		vi.useFakeTimers();
		const submitted: SubmittedUserInput[] = [];
		pendingInput = mode.getUserInput();
		void pendingInput.then(input => submitted.push(input));
		vi.advanceTimersByTime(800);
		await Promise.resolve();
		await Promise.resolve();
		vi.useRealTimers();
		expect(submitted).toHaveLength(0);
		expect(mode.loopModePaused).toBe(true);

		await session.prompt("Next request", { origin: "outside" });
		await session.waitForIdle();
		expect(requests).toHaveLength(2);
		expect(JSON.stringify(requests[1]?.messages).split(LOOP_BODY)).toHaveLength(2);
	} finally {
		mode.disableLoopMode();
		mode.onInputCallback?.({ text: "", cancelled: true, started: false });
		await pendingInput;
		vi.useRealTimers();
		await h.dispose();
	}
});
