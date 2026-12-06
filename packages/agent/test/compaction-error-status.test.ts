import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "bun:test";
import {
	type CompactionPreparation,
	compact,
	generateHandoff,
	generateSummary,
	NativeCompactionError,
	requestAnthropicNativeCompaction,
	type SummaryOptions,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as piUtils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers";
import {
	HISTORY_TEXT,
	makePreparation,
	SPLIT_TURN,
	sonnet,
	spyComplete,
	TURN_PREFIX_TEXT,
	textReply,
	userMessage,
} from "./helpers/tagent2";

// A provider 401/403 resolves with `stopReason: "error"` and `errorStatus`; compaction must surface
// that status on the thrown Error so the compaction model fallback in `SessionMaintenance`, which
// classifies the error with `AIError.classify`, can route to the authenticated fallback model. Every
// throw site shares `createSummarizationError`.

function errorReply(errorStatus: number | undefined, errorMessage: string): AssistantMessage {
	return {
		...createAssistantMessage([], "error"),
		errorMessage,
		...(errorStatus !== undefined ? { errorStatus } : {}),
	};
}

/** A length stop carrying stale auth error fields, which must not leak into the thrown error. */
const lengthReply = (content: AssistantMessage["content"]): AssistantMessage => ({
	...createAssistantMessage(content, "length"),
	errorStatus: 401,
	errorId: AIError.create(AIError.Flag.AuthFailed),
	errorMessage: "auth_unavailable",
});

const handoff = () =>
	generateHandoff([userMessage("begin", 1), textReply("ok")], sonnet(), "stale-key", {
		systemPrompt: ["sp"],
		tools: [],
	});

type StatusError = Error & { status?: number };

/** A length stop is local: the error carries no stale provider status, so it never reads as an auth failure. */
function expectIncompleteSummaryError(error: unknown, prefix: string): void {
	expect(error).toBeInstanceOf(Error);
	const e = error as StatusError;
	expect(e.message).toBe(`${prefix}: model output ended incomplete (stopReason: length)`);
	expect(e.status).toBeUndefined();
	expect(AIError.is(AIError.classify(e.message), AIError.Flag.AuthFailed)).toBe(false);
}

type SummaryRequest = "history" | "prefix" | "short";

/** Names a summary request by the conversation it carries; mock answers never repeat fixture text. */
function summaryRequestOf(ctx: Context): SummaryRequest {
	const messages = JSON.stringify(ctx.messages);
	if (messages.includes(TURN_PREFIX_TEXT)) return "prefix";
	if (messages.includes(HISTORY_TEXT)) return "history";
	return "short";
}

/**
 * Resolves on the next macrotask, after every queued promise job. On the local split-summary path
 * `compact()` starts, fails and cancels its requests through promise jobs alone, so this orders those steps.
 */
function afterQueuedJobs(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/**
 * Answers as a built-in provider does once cancelled: resolves `stopReason: "aborted"`, not a rejection.
 * `release` ends a request no abort reached, so a missing cancellation fails instead of hanging.
 */
async function answerWhenAborted(signal: AbortSignal | undefined, release: Promise<void>): Promise<AssistantMessage> {
	if (!signal?.aborted) {
		const aborted = Promise.withResolvers<void>();
		signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
		await Promise.race([aborted.promise, release]);
	}
	return { ...textReply("Partial summ", "aborted"), errorMessage: "Request was aborted" };
}

/** Starts a split-turn compact() whose requests run on `answer`; `settled` maps the outcome to the error (or undefined). */
function runSplit(
	answer: (kind: SummaryRequest, ctx: Context, signal: AbortSignal | undefined) => Promise<AssistantMessage>,
	{
		model = sonnet(),
		signal,
		preparation = {},
	}: { model?: Model; signal?: AbortSignal; preparation?: Partial<CompactionPreparation> } = {},
) {
	const started: Record<SummaryRequest, number> = { history: 0, prefix: 0, short: 0 };
	const requests: Promise<AssistantMessage>[] = [];
	const completeImpl: SummaryOptions["completeImpl"] = (_model, ctx, options) => {
		const kind = summaryRequestOf(ctx);
		started[kind]++;
		const request = answer(kind, ctx, options.signal);
		requests.push(request);
		return request;
	};
	const run = compact(makePreparation({ ...SPLIT_TURN, ...preparation }), model, "key", undefined, signal, {
		completeImpl,
		oneshotRetry: false,
	});
	return { run, started, requests };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("compaction error-status propagation", () => {
	test("generateHandoff carries a 401 status and the upstream body", async () => {
		spyComplete(errorReply(401, '401 {"type":"error","error":{"type":"authentication_error","message":"Invalid"}}'));
		const e = (await handoff().catch(err => err)) as StatusError;
		expect(e.status).toBe(401);
		expect(e.message).toMatch(/Handoff generation failed.*authentication_error/);
	});

	test("compact() fan-out carries a 403 status", async () => {
		spyComplete(errorReply(403, '403 {"error":{"type":"forbidden","message":"Access denied"}}'));
		const e = (await compact(makePreparation(SPLIT_TURN), sonnet(), "stale-key").catch(err => err)) as StatusError;
		expect(e.status).toBe(403);
		expect(e.message).toMatch(/Summarization failed|Turn prefix summarization failed/);
	});

	test("missing errorStatus attaches no status (auth_unavailable regex path)", async () => {
		spyComplete(errorReply(undefined, "503 auth_unavailable: no auth available (providers=codex)"));
		const e = (await handoff().catch(err => err)) as StatusError;
		expect(e).toBeInstanceOf(Error);
		expect(e.status).toBeUndefined();
		expect(e.message).toContain("auth_unavailable");
	});
});

// omp names a rejected request's dump file in the error it shows, and a HOME or logs directory can
// hold a phrase the error classifiers key on. Each row drives a compaction request against a local
// Anthropic server that rejects it, with omp's request dumps written under a path holding the phrase:
// the thrown error keeps the dump path for the user, and every decision its callers take from the
// error is the plain path's.

const ANTHROPIC_REJECTION = JSON.stringify({
	type: "error",
	error: { type: "invalid_request_error", message: "messages: text content blocks must be non-empty" },
	request_id: "req_local",
});

/** A local Anthropic model; its 40k window puts the summarizer's window floor at 5k tokens. */
function localAnthropic(baseUrl: string): Model {
	return buildModel({
		api: "anthropic-messages",
		name: "Local Anthropic",
		id: "claude-local-test",
		provider: "anthropic",
		baseUrl,
		contextWindow: 40_000,
		maxTokens: 8192,
		input: ["text"],
		reasoning: false,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	} satisfies ModelSpec<"anthropic-messages">);
}

/** About 8k tokens: above the 5k floor, so an overflow verdict would halve the window and ask again. */
const LONG_CONVERSATION = [userMessage(`audit ${"work ".repeat(8_000)}`, 1), textReply("audited")];

const summarize = (model: Model) => generateSummary(LONG_CONVERSATION, model, 16_384, "local-test-key");

/** The native request, wrapped as `compact()` wraps it when no native protocol succeeds. */
const compactNatively = (model: Model) =>
	requestAnthropicNativeCompaction(
		model,
		"local-test-key",
		{
			context: {
				systemPrompt: ["Test"],
				messages: [{ role: "user", content: "Audit the handlers.", timestamp: 1 }],
			},
			instructions: "Summarize.",
			maxTokens: 1024,
		},
		undefined,
		{ telemetry: undefined },
	).catch((error: unknown) => {
		throw new NativeCompactionError(error);
	});

/** Runs `request` against a server that rejects every call, with omp's request dumps under a path holding `localText`. */
async function failWithDumpsUnder(localText: string, request: (model: Model) => Promise<unknown>) {
	let requests = 0;
	const server = Bun.serve({
		port: 0,
		fetch: async incoming => {
			await incoming.text();
			requests++;
			return new Response(ANTHROPIC_REJECTION, { status: 400, headers: { "content-type": "application/json" } });
		},
	});
	const root = TempDir.createSync("@pi-compaction-dump-path-");
	try {
		const logsDir = path.join(root.path(), `home-${localText}`, ".omp", "logs");
		// Dumps are off under the test runner; turn them on for this request only.
		vi.spyOn(piUtils, "isBunTestRuntime").mockReturnValue(false);
		vi.spyOn(piUtils, "getLogsDir").mockReturnValue(logsDir);
		const error = await request(localAnthropic(server.url.toString().replace(/\/$/, ""))).then(
			() => {
				throw new Error("expected the compaction request to fail");
			},
			(caught: unknown) => caught,
		);
		vi.restoreAllMocks();

		// The instrument: omp dumped the rejected request under the path.
		expect((await fs.readdir(path.join(logsDir, "http-400-requests"))).length).toBeGreaterThan(0);
		expect(error).toBeInstanceOf(Error);
		return {
			shown: (error as Error).message,
			decisions: { requests, errorId: AIError.classify(error), status: AIError.status(error) },
		};
	} finally {
		server.stop(true);
		root.removeSync();
	}
}

describe("a compaction failure with local text in omp's request-dump path", () => {
	test.each([
		// SessionMaintenance moves to the next compaction model when the error classifies as an auth failure.
		{ source: "a summarization", localText: "auth_unavailable", request: summarize },
		// generateSummary halves the window and asks again when the error classifies as a context overflow.
		{ source: "a summarization", localText: "prompt is too long", request: summarize },
		// The native failure is classified through its NativeCompactionError wrapper.
		{ source: "an Anthropic native compaction", localText: "auth_unavailable", request: compactNatively },
	])(
		"$source keeps the dump path in its error and decides as the plain path does when the path holds $localText",
		async ({ localText, request }) => {
			const plain = await failWithDumpsUnder("plain", request);
			const hostile = await failWithDumpsUnder(localText, request);

			// The error the user is shown names the dump under the path.
			expect(hostile.shown).toContain(`home-${localText}`);
			expect(hostile.decisions).toEqual(plain.decisions);
		},
		30_000,
	);
});

describe("incomplete local summaries", () => {
	test("compact rejects a full summary that hit the output limit without another call", async () => {
		const completeImpl = vi.fn(async () => lengthReply([{ type: "text", text: "The remaining work is to" }]));
		const error = await compact(makePreparation(), sonnet(), "key", undefined, undefined, { completeImpl }).catch(
			(caught: unknown) => caught,
		);
		expectIncompleteSummaryError(error, "Summarization failed");
		expect(completeImpl).toHaveBeenCalledTimes(1);
	});

	test("compact rejects a split-turn prefix summary that hit the output limit", async () => {
		const { run } = runSplit(async kind =>
			kind === "prefix"
				? lengthReply([{ type: "thinking", thinking: "Preparing the summary" }])
				: textReply("Complete history summary."),
		);
		expectIncompleteSummaryError(await run.catch((caught: unknown) => caught), "Turn prefix summarization failed");
	});
});

describe("split-turn summary fan-out", () => {
	test("waits for a split summary to stop before returning the first failure", async () => {
		const failure = new Error("turn prefix summary failed");
		const prefixFails = Promise.withResolvers<void>();
		// An aborted history request keeps running until the test opens this gate.
		const historyStops = Promise.withResolvers<void>();
		let history: "idle" | "running" | "stopped" = "idle";
		const observed: { abortedWhile?: string; reason?: unknown; returnedWhile?: string } = {};

		const { run, started, requests } = runSplit(async (kind, _ctx, signal) => {
			if (kind === "prefix") {
				await prefixFails.promise;
				throw failure;
			}
			history = "running";
			signal?.addEventListener(
				"abort",
				() => Object.assign(observed, { abortedWhile: history, reason: signal.reason }),
				{ once: true },
			);
			try {
				await historyStops.promise;
				throw new Error("history summary stopped");
			} finally {
				history = "stopped";
			}
		});
		// Read the history state in the job where compact() settles.
		const settled = run.then(
			() => undefined,
			(error: unknown) => {
				observed.returnedWhile = history;
				return error;
			},
		);

		try {
			await afterQueuedJobs();
			expect(started).toEqual({ history: 1, prefix: 1, short: 0 });
			expect(observed.returnedWhile).toBeUndefined();

			// The prefix fails first: compact() must cancel history and wait for it to stop.
			prefixFails.resolve();
			await afterQueuedJobs();
			historyStops.resolve();

			expect(await settled).toBe(failure);
			expect(observed).toEqual({ abortedWhile: "running", reason: failure, returnedWhile: "stopped" });
			expect(started).toEqual({ history: 1, prefix: 1, short: 0 });
		} finally {
			prefixFails.resolve();
			historyStops.resolve();
			await Promise.allSettled([settled, ...requests]);
		}
	});

	test("starts no further history window once a turn-prefix failure aborts the fold", async () => {
		const failure = new Error("turn prefix summary failed");
		const prefixFails = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let firstWindow = "";
		// More history than one summary window of a 40k-token model holds.
		const messagesToSummarize = Array.from({ length: 12 }, (_, i) => [
			userMessage(`${HISTORY_TEXT} ${i} ${"work ".repeat(2_000)}`),
			textReply(`history reply ${i}`),
		]).flat();

		// A window can hold a lone assistant reply carrying no fixture text: anything not prefix is history.
		const { run, started, requests } = runSplit(
			async (kind, ctx, signal) => {
				if (kind === "prefix") {
					await prefixFails.promise;
					throw failure;
				}
				firstWindow ||= JSON.stringify(ctx.messages);
				return answerWhenAborted(signal, release.promise);
			},
			{ model: { ...sonnet(), contextWindow: 40_000 }, preparation: { messagesToSummarize } },
		);
		let compactionSettled = false;
		const settled = run.then(
			() => {
				compactionSettled = true;
			},
			(error: unknown) => {
				compactionSettled = true;
				return error;
			},
		);

		try {
			// The first window stops short of the last turn, so the fold has more windows to send.
			await afterQueuedJobs();
			expect(started).toEqual({ history: 1, prefix: 1, short: 0 });
			expect(firstWindow).toContain(`${HISTORY_TEXT} 0 `);
			expect(firstWindow).not.toContain(`${HISTORY_TEXT} 11 `);

			// The prefix failure aborts the first window; the fold must end instead of sending the next.
			prefixFails.resolve();
			await afterQueuedJobs();
			expect(compactionSettled).toBe(true);
			expect(await settled).toBe(failure);
			expect(started).toEqual({ history: 1, prefix: 1, short: 0 });
		} finally {
			prefixFails.resolve();
			release.resolve();
			await Promise.allSettled([settled, ...requests]);
		}
	}, 15_000);

	test("aborts both split summaries with the caller's own reason", async () => {
		const controller = new AbortController();
		const reason = new Error("caller cancelled compaction");
		const release = Promise.withResolvers<void>();
		const observed: Partial<Record<SummaryRequest, unknown>> = {};

		const { run, started, requests } = runSplit(
			(kind, _ctx, signal) => {
				signal?.addEventListener("abort", () => (observed[kind] = signal.reason), { once: true });
				return answerWhenAborted(signal, release.promise);
			},
			{ signal: controller.signal },
		);
		const settled = run.then(
			() => undefined,
			(error: unknown) => error,
		);

		try {
			await afterQueuedJobs();
			expect(started).toEqual({ history: 1, prefix: 1, short: 0 });

			controller.abort(reason);
			await afterQueuedJobs();
			expect(observed).toEqual({ history: reason, prefix: reason });

			const error = await settled;
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).name).toBe("AbortError");
			expect(started).toEqual({ history: 1, prefix: 1, short: 0 });
		} finally {
			release.resolve();
			await Promise.allSettled([settled, ...requests]);
		}
	}, 15_000);

	test("runs both split summaries concurrently when both succeed", async () => {
		const prefixAnswers = Promise.withResolvers<void>();
		const historyAnswers = Promise.withResolvers<void>();
		let historyAbortedAtAnswer: boolean | undefined;

		const { run, started, requests } = runSplit(async (kind, _ctx, signal) => {
			if (kind === "prefix") {
				await prefixAnswers.promise;
				return textReply("Turn prefix summary.");
			}
			if (kind === "history") {
				await historyAnswers.promise;
				historyAbortedAtAnswer = signal?.aborted === true;
				return textReply("History summary.");
			}
			return textReply("Short summary.");
		});

		try {
			await afterQueuedJobs();
			expect(started).toEqual({ history: 1, prefix: 1, short: 0 });

			// The prefix answers first; its success cancels nothing.
			prefixAnswers.resolve();
			await afterQueuedJobs();
			historyAnswers.resolve();
			const result = await run;

			expect(historyAbortedAtAnswer).toBe(false);
			expect(result.summary).toContain("History summary.");
			expect(result.summary).toContain("Turn prefix summary.");
			expect(started).toEqual({ history: 1, prefix: 1, short: 1 });
		} finally {
			prefixAnswers.resolve();
			historyAnswers.resolve();
			await Promise.allSettled([run, ...requests]);
		}
	});
});

test("generateSummary starts no window on an already-aborted signal", async () => {
	const controller = new AbortController();
	controller.abort(new Error("caller cancelled compaction"));
	const completeImpl = vi.fn(async () => textReply("History summary."));

	const error = await generateSummary(
		[userMessage(HISTORY_TEXT)],
		sonnet(),
		16_384,
		"key",
		controller.signal,
		undefined,
		undefined,
		{ completeImpl, oneshotRetry: false },
	).catch((caught: unknown) => caught);

	expect(error).toBeInstanceOf(AIError.AbortError);
	expect(completeImpl).not.toHaveBeenCalled();
});
