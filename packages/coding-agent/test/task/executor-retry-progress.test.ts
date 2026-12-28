/** The automatic retry a subagent's progress reports while its session retries, and the retry failure its result keeps. */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { executorOptions, fakeSession, mockCreateAgentSession, yieldEnd } from "../helpers/ucodingagen9";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("subagent retry progress", () => {
	// Failure mode: the subagent's session ends an older retry after a newer one started (a failure that settled while
	// the older retry's end was still recorded). The older end clears the newer retry from the progress the parent
	// reads, and a failed older end leaves "auto-retry gave up" on a run whose last retry recovered.
	it("keeps reporting a newer retry when an older retry ends after it started", async () => {
		let latest: AgentProgress | undefined;
		let afterOlderEnd: AgentProgress | undefined;
		const fake = fakeSession({
			onPrompt: async handle => {
				handle.emit({
					type: "auto_retry_start",
					saga: 1,
					attempt: 1,
					maxAttempts: 3,
					delayMs: 0,
					errorMessage: "503 before the tool",
				});
				handle.emit({
					type: "auto_retry_start",
					saga: 2,
					attempt: 1,
					maxAttempts: 3,
					delayMs: 60_000,
					errorMessage: "503 after the tool",
				});
				handle.emit({ type: "auto_retry_end", saga: 1, success: false, attempt: 1, finalError: "write failed" });
				afterOlderEnd = latest;
				handle.emit({ type: "auto_retry_end", saga: 2, success: true, attempt: 1 });
				handle.emit(yieldEnd());
			},
		});
		mockCreateAgentSession(fake.session);
		const result = await runSubprocess(
			executorOptions({ eventBus: new EventBus(), onProgress: progress => (latest = progress) }),
		);

		expect({
			retryAfterOlderEnd: afterOlderEnd?.retryState?.errorMessage,
			failureAfterOlderEnd: afterOlderEnd?.retryFailure,
			resultFailure: result.retryFailure,
		}).toEqual({
			retryAfterOlderEnd: "503 after the tool",
			failureAfterOlderEnd: undefined,
			resultFailure: undefined,
		});
	});

	// Failure mode: an empty-stop cap that capped no retry saga ends while the subagent's other run retries. Its end,
	// whose number no start named, clears that retry from the progress the parent reads, and reports the cap's failure
	// with the retry's attempt count.
	it("keeps reporting a retry when an empty-stop cap's end arrives, and reports the cap's failure", async () => {
		let latest: AgentProgress | undefined;
		let afterCapEnd: AgentProgress | undefined;
		const fake = fakeSession({
			onPrompt: async handle => {
				handle.emit({
					type: "auto_retry_start",
					saga: 1,
					attempt: 1,
					maxAttempts: 3,
					delayMs: 60_000,
					errorMessage: "429 rate limited",
				});
				handle.emit({
					type: "auto_retry_end",
					saga: 2,
					success: false,
					attempt: 3,
					finalError: "empty stop after retry cap",
				});
				afterCapEnd = latest;
				handle.emit({ type: "auto_retry_end", saga: 1, success: true, attempt: 1 });
				handle.emit(yieldEnd());
			},
		});
		mockCreateAgentSession(fake.session);
		await runSubprocess(executorOptions({ eventBus: new EventBus(), onProgress: progress => (latest = progress) }));

		expect({ retry: afterCapEnd?.retryState?.errorMessage, failure: afterCapEnd?.retryFailure }).toEqual({
			retry: "429 rate limited",
			failure: { attempt: 3, errorMessage: "empty stop after retry cap" },
		});
	});
});
