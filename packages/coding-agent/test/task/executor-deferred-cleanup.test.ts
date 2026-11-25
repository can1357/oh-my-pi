/**
 * Deferred-cleanup outcome contract (issue #9670).
 *
 * When a subagent's teardown (advisor catch-up, session disposal, owner-job
 * reaping) drains past the shared cleanup deadline, `runSubprocess` hands the
 * remaining work off asynchronously. That hand-off MUST NOT rewrite the run's
 * terminal outcome: a successful `yield` stays a success, and a genuinely
 * aborted run stays aborted. Previously the deferral unconditionally forced
 * `aborted`/exitCode 1, so a valid `agent()` result was discarded as
 * `RuntimeError: cleanup exceeded N ms`.
 *
 * The deferred-cleanup path is exercised deterministically with a blocking
 * teardown and a zero grace, so no wall-clock timers are needed.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	assistantStop,
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	sessionEvents,
} from "../helpers/Ucodingagen10";

/**
 * Minimal mock session whose teardown (`abort`/`dispose`) can be blocked to
 * force the deferred-cleanup path, and whose first prompt runs `onPrompt` to
 * either yield or trigger a caller-signal abort.
 */
function mockSession(opts: {
	onPrompt: (emit: (event: AgentSessionEvent) => void) => void;
	abort?: () => Promise<void>;
	dispose?: () => Promise<void>;
}): AgentSession {
	const { emit, subscribe } = sessionEvents();
	const state = { messages: [] as AssistantMessage[] };
	const defaults = childSessionDefaults();
	return {
		...defaults,
		state,
		subscribe,
		prompt: async () => {
			const msg = assistantStop("done");
			state.messages.push(msg);
			emit({ type: "message_end", message: msg } as AgentSessionEvent);
			opts.onPrompt(emit);
			return true;
		},
		getLastAssistantMessage: () => state.messages[state.messages.length - 1],
		getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
		abort: opts.abort ?? (async () => {}),
		dispose: async () => {
			await defaults.dispose();
			await opts.dispose?.();
		},
	} as unknown as AgentSession;
}

describe("runSubprocess deferred cleanup outcome (issue #9670)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps a genuinely aborted run aborted when its cleanup is deferred", async () => {
		const controller = new AbortController();
		const abortGate = Promise.withResolvers<void>();
		const session = mockSession({
			// The caller cancels mid-run before any yield: a genuine abort.
			onPrompt: () => controller.abort(),
			// The session's abort cleanup never settles within the grace window.
			abort: () => abortGate.promise,
		});
		mockCreateAgentSession(session);

		let deferredCleanup: Promise<void> | undefined;
		const result = await runSubprocess(
			executorOptions("issue-9670-aborted", {
				keepAlive: false,
				signal: controller.signal,
				cleanupGraceMs: 0,
				onCleanupDeferred: completion => {
					deferredCleanup = completion;
				},
			}),
		);

		expect(result.aborted).toBe(true);
		expect(result.exitCode).toBe(1);
		expect(result.abortReason).toBe("cleanup exceeded 0 ms");
		expect(deferredCleanup).toBeDefined();
		abortGate.resolve();
		await deferredCleanup;
	});
});
