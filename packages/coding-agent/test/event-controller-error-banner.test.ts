import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { PREVIEW_LIMITS, TRUNCATE_LENGTHS } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { workingLabel, workingMessage, type WorkingSpec } from "../src/ui/dock/working";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { assistant, emit, thinkingTracker, useEventControllerEnv } from "./helpers/t-coding-agen-1";
import { blockText } from "./helpers/transcript-text";

useEventControllerEnv();
afterEach(() => {
	setSystemTime();
});

function createFixture(streamingMessage?: AssistantMessage) {
	const sessionState = { isStreaming: false };
	const ctx = createInteractiveModeContext(
		Object.assign(thinkingTracker(), {
			streamingMessage,
			session: {
				get isStreaming() {
					return sessionState.isStreaming;
				},
			},
		}),
	);
	// The streaming reply the turn ends on.
	const streaming = ctx.presentAssistant();
	if (streamingMessage) ctx.streaming = streaming;
	return {
		controller: new EventController(ctx),
		ctx,
		sessionState,
		streaming,
		setErrorPinned: vi.spyOn(streaming.errorPinned, "set"),
		showPinnedError: vi.spyOn(ctx, "showPinnedError"),
		clearPinnedError: vi.spyOn(ctx, "clearPinnedError"),
		showError: vi.spyOn(ctx, "showError"),
	};
}

/** A fixture whose streaming turn just ended on `message`. */
async function endedOn(message: AssistantMessage) {
	const fixture = createFixture(message);
	await emit(fixture.controller, "message_end", { message });
	return fixture;
}

function errorReply(errorMessage: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return assistant("draft", { stopReason: "error", errorMessage, ...overrides });
}

function transientError(errorMessage: string): AssistantMessage {
	return errorReply(errorMessage, { errorId: AIError.create(AIError.Flag.Transient) });
}

function emptyOutputError(): AssistantMessage {
	return errorReply("Gemini API returned a thought-only response without final output", {
		content: [{ type: "thinking", thinking: "Reasoning finished without final output." }],
		errorId: AIError.create(AIError.Flag.Transient, AIError.Flag.EmptyResponse),
	});
}

describe("EventController error banner", () => {
	it("bounds and sanitizes multiline provider errors in fallback warnings", async () => {
		const { controller, ctx } = createFixture();
		const showWarning = vi.spyOn(ctx, "showWarning");
		const reason = `Request failed: \u001b[31m503 unavailable\u001b[0m\n${"<html>error</html>\n".repeat(1000)}`;
		await emit(controller, "retry_fallback_applied", {
			from: "source/model",
			to: "target/model",
			role: "default",
			reason,
		});
		const warning = showWarning.mock.calls[0][0];
		expect(warning).toContain("source/model -> target/model");
		const lines = warning.split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[1]).toContain("503 unavailable");
		expect(lines[1]).not.toContain("\u001b");
		expect(Bun.stringWidth(lines[1])).toBeLessThanOrEqual(TRUNCATE_LENGTHS.LINE * PREVIEW_LIMITS.COLLAPSED_LINES);
	});

	it("pins a terminal provider error, hiding the inline copy until the next turn starts", async () => {
		const errorMessage = "Output blocked by content filtering policy";
		const { controller, showPinnedError, clearPinnedError, setErrorPinned } = await endedOn(errorReply(errorMessage));

		expect(showPinnedError).toHaveBeenCalledTimes(1);
		expect(showPinnedError).toHaveBeenCalledWith(errorMessage);
		expect(setErrorPinned).toHaveBeenCalledWith(true);
		setErrorPinned.mockClear();

		await emit(controller, "agent_start");
		expect(clearPinnedError).toHaveBeenCalledTimes(1);
		expect(setErrorPinned).toHaveBeenCalledWith(false);
	});

	it.each([
		["a normal stop", assistant("draft")],
		["an aborted turn", assistant("draft", { stopReason: "aborted", errorMessage: "Operation aborted" })],
	])("does not pin a banner for %s", async (_name, message) => {
		const { showPinnedError } = await endedOn(message);
		expect(showPinnedError).not.toHaveBeenCalled();
	});

	it("shows the same Beijing-time quota reset in the banner and retry row", async () => {
		setSystemTime(new Date("2026-01-05T00:00:00Z"));
		const errorMessage = "Usage limit reached. Your limit will reset at 2026-01-05 09:00:00";
		const message = errorReply(errorMessage, { provider: "zai", errorId: AIError.create(AIError.Flag.UsageLimit) });
		const { controller, ctx, showPinnedError } = await endedOn(message);
		const label = "Zai account usage limit reached; resets in 1h";
		expect(showPinnedError).toHaveBeenCalledWith(label);
		await emit(controller, "auto_retry_start", {
			attempt: 1,
			maxAttempts: 3,
			delayMs: 3_600_000,
			errorMessage,
			errorId: message.errorId,
		});
		const now = Date.now();
		expect(ctx.showWorking).toHaveBeenCalledWith(
			"retry",
			expect.objectContaining({
				variant: expect.objectContaining({ reason: "Zai account usage limit reached", resetAt: now + 3_600_000 }),
			}),
		);
		const showWorking = ctx.showWorking as unknown as { mock: { calls: [string, WorkingSpec][] } };
		const spec = showWorking.mock.calls.at(-1)![1];
		expect(workingLabel(spec, now)).toBe(`Retrying · attempt 1 of 3 · ${label}`);
	});

	it("suppresses a recoverable empty-output error while session continuation starts", async () => {
		const { controller, showPinnedError, setErrorPinned } = await endedOn(emptyOutputError());

		expect(setErrorPinned).toHaveBeenCalledWith(true);
		expect(showPinnedError).not.toHaveBeenCalled();
		setErrorPinned.mockClear();

		await emit(controller, "agent_start");
		expect(setErrorPinned).not.toHaveBeenCalled();
	});

	it("keeps a terminal empty-output error pinned without adding a duplicate failure banner", async () => {
		const message = emptyOutputError();
		const { controller, showPinnedError, clearPinnedError, showError } = await endedOn(message);
		expect(showPinnedError).not.toHaveBeenCalled();

		const finalError = "Assistant returned no final output after retry cap; try switching models";
		message.errorId = AIError.create();
		message.errorMessage = finalError;
		clearPinnedError.mockClear();
		await emit(controller, "auto_retry_end", { success: false, attempt: 3, finalError });

		expect(clearPinnedError).not.toHaveBeenCalled();
		expect(showError).not.toHaveBeenCalled();
		expect(showPinnedError).toHaveBeenCalledWith(finalError);
	});

	it("pins the retry failure when the spent budget rewrites the turn's error", async () => {
		const message = transientError("500 upstream overloaded");
		const { controller, showPinnedError, showError } = await endedOn(message);
		showPinnedError.mockClear();
		message.errorMessage = "Retry budget exhausted after 2 retries: 500 upstream overloaded";

		await emit(controller, "auto_retry_end", { success: false, attempt: 2, finalError: "500 upstream overloaded" });

		expect(showError).not.toHaveBeenCalled();
		expect(showPinnedError).toHaveBeenCalledWith("Retry failed after 2 attempts: 500 upstream overloaded");
	});

	it("pins no banner in Tern over a reply's own error card, only over a reply that made tool calls", async () => {
		/** Whether ending a native turn on `message`, then failing its retries when `retried`, pins a banner. */
		const pins = async (message: AssistantMessage, retried = false) => {
			const { controller, ctx, showPinnedError, showError } = createFixture(message);
			vi.spyOn(ctx.shell, "native").mockReturnValue(true);
			await emit(controller, "message_end", { message });
			if (retried) {
				await emit(controller, "auto_retry_end", { success: false, attempt: 3, finalError: message.errorMessage });
				expect(showError).not.toHaveBeenCalled();
			}
			return showPinnedError.mock.calls.length > 0;
		};
		const toolCall = { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } } as const;

		expect(await pins(errorReply("Refusal (reasoning_extraction)"))).toBe(false);
		expect(await pins(transientError("Service unavailable"), true)).toBe(false);
		expect(await pins(errorReply("Refusal (reasoning_extraction)", { content: [toolCall] }))).toBe(true);
	});

	it("keeps retry-attempt context when a terminal provider error is pinned", async () => {
		const { controller, showPinnedError, showError } = await endedOn(transientError("Service unavailable"));
		showPinnedError.mockClear();

		await emit(controller, "auto_retry_end", { success: false, attempt: 3, finalError: "Service unavailable" });

		expect(showError).not.toHaveBeenCalled();
		expect(showPinnedError).toHaveBeenCalledWith("Retry failed after 3 attempts: Service unavailable");
	});

	it("surfaces a local continuation failure instead of the stale pinned provider error", async () => {
		const providerError = "Service unavailable";
		const message = transientError(providerError);
		const { controller, showPinnedError, clearPinnedError, showError, setErrorPinned } = await endedOn(message);
		await emit(controller, "auto_retry_start", {
			attempt: 1,
			maxAttempts: 2,
			delayMs: 0,
			errorMessage: providerError,
			errorId: message.errorId,
		});
		expect(clearPinnedError).toHaveBeenCalled();
		showPinnedError.mockClear();
		setErrorPinned.mockClear();

		const finalError = `Retry continuation failed locally: local hook failed. Original error: ${providerError}`;
		await emit(controller, "auto_retry_end", { success: false, attempt: 1, finalError });

		expect(showPinnedError).not.toHaveBeenCalled();
		expect(setErrorPinned).toHaveBeenCalledWith(false);
		expect(showError).toHaveBeenCalledWith(`Retry failed after 1 attempts: ${finalError}`);
	});

	it("shows a failed retry banner when no terminal assistant error exists", async () => {
		const { controller, showError } = createFixture();
		const finalError = "Assistant returned empty stop after retry cap";

		await emit(controller, "auto_retry_end", { success: false, attempt: 3, finalError });

		expect(showError).toHaveBeenCalledWith(`Retry failed after 3 attempts: ${finalError}`);
	});

	// Failure mode: an empty-stop cap that capped no retry saga ends while another run's retry is outstanding. Its end,
	// whose number no start named, closes that retry's window: the retry row goes away while the retry still runs.
	it("shows the failure of a retry end no start named and keeps another retry's row", async () => {
		const { controller, ctx, showError } = createFixture();
		await emit(controller, "auto_retry_start", {
			saga: 1,
			attempt: 1,
			maxAttempts: 3,
			delayMs: 500,
			errorMessage: "429 rate limited",
		});
		const finalError = "Assistant returned empty stop after retry cap";
		await emit(controller, "auto_retry_end", { saga: 2, success: false, attempt: 3, finalError });

		expect({ working: ctx.working, errors: showError.mock.calls }).toEqual({
			working: "retry",
			errors: [[`Retry failed after 3 attempts: ${finalError}`]],
		});
	});

	// Failure mode: an older retry fails after a newer retry started (its close was still being recorded). Its end shows
	// neither its "Retry failed" error nor the error of the attempt it did not account for; or it shows the newer
	// retry's hidden attempt as well, or removes the newer retry's row.
	it("shows an older retry's failure and its own hidden attempt while a newer retry runs", async () => {
		const { controller, ctx, showError } = createFixture();
		const failedReply = async (errorMessage: string) => {
			const message = transientError(errorMessage);
			await emit(controller, "message_start", { message });
			const view = ctx.streaming!;
			await emit(controller, "message_end", { message });
			return vi.spyOn(view.errorPinned, "set");
		};
		const older = await failedReply("503 before the tool");
		await emit(controller, "auto_retry_start", {
			saga: 1,
			attempt: 1,
			maxAttempts: 3,
			delayMs: 0,
			errorMessage: "503 before the tool",
		});
		const newer = await failedReply("503 after the tool");
		await emit(controller, "auto_retry_start", {
			saga: 2,
			attempt: 1,
			maxAttempts: 3,
			delayMs: 500,
			errorMessage: "503 after the tool",
		});
		older.mockClear();
		newer.mockClear();
		const finalError = "Retry continuation failed locally: local hook failed";
		await emit(controller, "auto_retry_end", { saga: 1, success: false, attempt: 1, finalError });

		expect({
			working: ctx.working,
			olderErrorPinned: older.mock.calls,
			newerErrorPinned: newer.mock.calls,
			errors: showError.mock.calls,
		}).toEqual({
			working: "retry",
			olderErrorPinned: [[false]],
			newerErrorPinned: [],
			errors: [[`Retry failed after 1 attempts: ${finalError}`]],
		});
	});

	// Failure mode: while a retry runs, its attempt's error is pinned. A late failed end of another retry (an older one,
	// or an empty-stop cap's) unpins that banner, so the running retry's own failed end shows a plain error instead of
	// pinning its "Retry failed" banner.
	it.each([
		["an older retry's", 1],
		["an empty-stop cap's", 3],
	])("keeps the running retry's pinned error through %s failed end", async (_name, saga) => {
		const { controller, ctx, showError, showPinnedError, clearPinnedError } = createFixture();
		await emit(controller, "auto_retry_start", {
			saga: 1,
			attempt: 1,
			maxAttempts: 3,
			delayMs: 0,
			errorMessage: "503 before the tool",
		});
		await emit(controller, "auto_retry_start", {
			saga: 2,
			attempt: 1,
			maxAttempts: 3,
			delayMs: 0,
			errorMessage: "503 after the tool",
		});
		const message = transientError("503 after the tool");
		await emit(controller, "message_start", { message });
		const running = ctx.streaming!;
		await emit(controller, "message_end", { message });
		const runningErrorPinned = vi.spyOn(running.errorPinned, "set");
		showPinnedError.mockClear();
		clearPinnedError.mockClear();
		await emit(controller, "auto_retry_end", { saga, success: false, attempt: 1, finalError: "write failed" });
		const clearedByOtherEnd = clearPinnedError.mock.calls.length;
		await emit(controller, "auto_retry_end", {
			saga: 2,
			success: false,
			attempt: 1,
			finalError: "503 after the tool",
		});

		expect({
			clearedByOtherEnd,
			unpinned: runningErrorPinned.mock.calls,
			pinned: showPinnedError.mock.calls,
			errors: showError.mock.calls,
		}).toEqual({
			clearedByOtherEnd: 0,
			unpinned: [],
			pinned: [["Retry failed after 1 attempts: 503 after the tool"]],
			errors: [["Retry failed after 1 attempts: write failed"]],
		});
	});

	// Failure mode: an older retry's end arrives after the newer retry ended and pinned its "Retry failed" banner, so no
	// window is open any more. The older end clears that banner (recovered, with its retry errors) or unpins it (failed).
	it.each([
		[
			"a recovered",
			{
				success: true,
				attempt: 1,
				retryErrors: [
					{
						entryId: "older-entry",
						persistenceKey: "older-persistence-key",
						note: "error; retried",
						retryRecovery: {
							kind: "auto-retry",
							status: "recovered",
							attempt: 1,
							recovery: "plain",
							note: "error; retried",
						} as const,
					},
				],
			},
			[],
		],
		[
			"a failed",
			{ success: false, attempt: 1, finalError: "write failed" },
			["Retry failed after 1 attempts: write failed"],
		],
	])(
		"keeps a finished retry's pinned failure through %s older end that arrives after it",
		async (_name, olderEnd, errors) => {
			const { controller, ctx, showError, showPinnedError, clearPinnedError } = createFixture();
			await emit(controller, "auto_retry_start", {
				saga: 1,
				attempt: 1,
				maxAttempts: 1,
				delayMs: 0,
				errorMessage: "503 before the tool",
			});
			await emit(controller, "auto_retry_start", {
				saga: 2,
				attempt: 1,
				maxAttempts: 1,
				delayMs: 0,
				errorMessage: "503 after the tool",
			});
			const message = transientError("503 after the tool");
			await emit(controller, "message_start", { message });
			const failed = ctx.streaming!;
			await emit(controller, "message_end", { message });
			await emit(controller, "auto_retry_end", {
				saga: 2,
				success: false,
				attempt: 1,
				finalError: "503 after the tool",
			});
			const failedErrorPinned = vi.spyOn(failed.errorPinned, "set");
			showPinnedError.mockClear();
			clearPinnedError.mockClear();
			await emit(controller, "auto_retry_end", { saga: 1, ...olderEnd });

			expect({
				cleared: clearPinnedError.mock.calls.length,
				unpinned: failedErrorPinned.mock.calls,
				errors: showError.mock.calls.map(([error]) => error),
			}).toEqual({ cleared: 0, unpinned: [], errors });
		},
	);

	// Failure mode: a view change keeps the replies the old view hid at an `auto_retry_start`. A focused session numbers
	// its retries from 1 too, so a later failed end with the same number shows the old view's hidden reply.
	it("forgets the old view's hidden replies when the view changes", async () => {
		const { controller, ctx } = createFixture();
		const message = transientError("503 in the old view");
		await emit(controller, "message_start", { message });
		const oldReply = ctx.streaming!;
		await emit(controller, "message_end", { message });
		await emit(controller, "auto_retry_start", {
			saga: 1,
			attempt: 1,
			maxAttempts: 3,
			delayMs: 500,
			errorMessage: "503 in the old view",
		});
		const oldErrorPinned = vi.spyOn(oldReply.errorPinned, "set");
		controller.resetTranscriptAnchors();
		await emit(controller, "auto_retry_end", {
			saga: 1,
			success: false,
			attempt: 1,
			finalError: "503 in the new view",
		});

		expect(oldErrorPinned.mock.calls).toEqual([]);
	});

	it("keeps a recovered attempt's error out of the banner and transcript", async () => {
		const errorMessage = "The socket connection was closed unexpectedly before the response completed";
		const message = transientError(errorMessage);
		message.content = [{ type: "thinking", thinking: "Partial reasoning" }];
		const { controller, ctx, clearPinnedError, setErrorPinned, streaming } = await endedOn(message);
		clearPinnedError.mockClear();
		setErrorPinned.mockClear();

		// The retry row counts its delay down from the wall clock; hold it still so the row shows the whole delay.
		setSystemTime(Date.now());
		await emit(controller, "auto_retry_start", {
			attempt: 1,
			maxAttempts: 3,
			delayMs: 500,
			errorMessage,
			errorId: message.errorId,
		});

		expect(clearPinnedError).toHaveBeenCalledTimes(1);
		expect(ctx.working).toBe("retry");
		const showWorking = ctx.showWorking as unknown as { mock: { calls: [string, WorkingSpec][] } };
		const spec = showWorking.mock.calls.at(-1)![1];
		expect(workingMessage(spec, spec.startedAt, key => key)).toContain(
			"Retrying (1/3) in 500ms · The socket connection was closed",
		);

		await emit(controller, "agent_start");
		expect(setErrorPinned).not.toHaveBeenCalledWith(false);

		const retryRecovery = {
			kind: "auto-retry",
			status: "recovered",
			attempt: 1,
			recovery: "plain",
			note: "error; retried",
		} as const;
		await emit(controller, "auto_retry_end", {
			success: true,
			attempt: 1,
			retryErrors: [
				{ entryId: "entry", persistenceKey: "test-persistence-key", note: "error; retried", retryRecovery },
			],
		});

		expect(streaming.message.peek()?.retryRecovery as unknown).toEqual(retryRecovery);
		const transcript = blockText(streaming.block);
		expect(transcript).not.toContain(errorMessage);
		expect(transcript).toContain("error; retried");
	});

	it("initializes a new provider error from the active expanded mode", async () => {
		const errorMessage = Array.from({ length: 30 }, (_, i) => `provider error detail line ${i}`).join("\n");
		const { controller, ctx } = createFixture();
		ctx.toolOutputExpanded = true;

		await emit(controller, "message_start", { message: assistant() });
		const view = ctx.streaming!;
		view.message.set(errorReply(errorMessage, { content: [] }));

		const rendered = blockText(view.block);
		expect(rendered).toContain("provider error detail line 29");
		expect(rendered).not.toContain("more lines");
	});

	it("hides a reply's inline error while pinned and restores it afterwards", () => {
		const view = createFixture().ctx.presentAssistant(errorReply("400 invalid reasoning value", { content: [] }));

		expect(blockText(view.block)).toContain("400 invalid reasoning value");
		view.errorPinned.set(true);
		expect(blockText(view.block)).not.toContain("400 invalid reasoning value");
		view.errorPinned.set(false);
		expect(blockText(view.block)).toContain("400 invalid reasoning value");
	});
});

it("shows the first observed thinking delta on the active streaming component", async () => {
	const { controller, ctx } = createFixture();
	await emit(controller, "message_start", { message: assistant() });
	const view = ctx.streaming!;

	await emit(controller, "message_update", {
		message: assistant([{ type: "thinking", thinking: "server-side reasoning" }]),
		assistantMessageEvent: { type: "thinking_delta", delta: "server-side reasoning", contentIndex: 0 },
	});

	expect(blockText(view.block, 80)).toContain("server-side reasoning");
});

describe("EventController working row reconciliation", () => {
	const retryRow: WorkingSpec = {
		label: "Retrying",
		startedAt: 0,
		variant: { kind: "retry", attempt: 1, max: 3, delayMs: 1000 },
	};

	it("restores the working row after compaction while the focused session streams", async () => {
		const { controller, ctx, sessionState } = createFixture();
		ctx.showWorking("compaction", { label: "Compacting…", startedAt: 0, variant: { kind: "compaction" } });
		sessionState.isStreaming = true;

		await emit(controller, "auto_compaction_end", {
			action: "context-full",
			result: undefined,
			aborted: false,
			willRetry: false,
			skipped: true,
		});

		expect(ctx.clearWorking).toHaveBeenCalledWith("compaction");
		expect(ctx.flushCompactionQueue).toHaveBeenCalledWith({ willRetry: false });
		expect(ctx.ensureWorkingRow).toHaveBeenCalledTimes(1);
		expect(ctx.working).toBe("turn");
	});

	// A transient row (auto-compaction / auto-retry) can take the working row down mid-turn, e.g. while a
	// `task` subagent runs (#3858); the next live tool event restores it, unless a retry countdown holds it.
	it.each([
		["tool_execution_update", { toolCallId: "missing", partialResult: {} }],
		[
			"tool_execution_end",
			{
				toolCallId: "task-1",
				toolName: "task",
				isError: false,
				result: { content: [{ type: "text", text: "ok" }], details: {} },
			},
		],
	] as const)("self-heals a missing working row on %s, but not over a retry countdown", async (type, fields) => {
		const healed = createFixture();
		healed.sessionState.isStreaming = true;
		await emit(healed.controller, type, fields);
		expect(healed.ctx.ensureWorkingRow).toHaveBeenCalledTimes(1);

		const retrying = createFixture();
		retrying.ctx.showWorking("retry", retryRow);
		retrying.sessionState.isStreaming = true;
		await emit(retrying.controller, type, fields);
		expect(retrying.ctx.ensureWorkingRow).not.toHaveBeenCalled();
		expect(retrying.ctx.working).toBe("retry");
	});
});
