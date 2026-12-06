import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as piUtils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { useSessionHarness } from "./helpers/agent-session-9";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

// omp names a rejected request's dump file in the error it shows. The path is
// local text: a HOME or logs directory can hold any phrase a retry decision
// keys on. Each test drives a session against a local Responses server, with
// omp's request dumps written under a path that holds one decision's phrase,
// and requires the session to decide as it does for a plain path.

const MODEL = buildModel({
	api: "openai-responses",
	provider: "openai",
	id: "local-responses-test",
	name: "Local Responses Test",
	baseUrl: "http://127.0.0.1",
	contextWindow: 200_000,
	maxTokens: 8192,
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} satisfies ModelSpec<"openai-responses">);

// A model-side decode fault: a 400 the session retries.
const DECODE_FAULT_BODY = { error: { message: "Floating point NaN detected in generation" } };
// A request-validation rejection: the same request fails the same way, so it must fail at once.
const INVALID_REQUEST_MESSAGE = "messages: text content blocks must be non-empty";
const INVALID_REQUEST_BODY = { error: { message: INVALID_REQUEST_MESSAGE, type: "invalid_request_error" } };

function recoveredResponse(): Response {
	const responseId = "resp_recovered";
	const item = {
		type: "message",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "Recovered" }],
	};
	const events = [
		{ type: "response.created", response: { id: responseId, status: "in_progress" } },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id: responseId, status: "completed", usage: { total_tokens: 2 } } },
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

/** What the session decided about a turn whose first request was rejected. */
interface Outcome {
	requests: number;
	retryDelays: number[];
	stopReason: AssistantMessage["stopReason"] | undefined;
}

describe("local text in omp's request-dump path", () => {
	const base = useSessionHarness({ openai: "local-test-key" });
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * One prompt against a server answering request `n` with `reply(n)`, with
	 * omp's rejected-request dumps (off under the test runner) written under a
	 * logs directory whose path carries `localText`.
	 */
	async function promptWithDumpsUnder(localText: string, reply: (n: number) => Response): Promise<Outcome> {
		let requests = 0;
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				await request.text();
				requests++;
				return reply(requests);
			},
		});
		base.defer(() => server.stop(true));
		const root = TempDir.createSync("@pi-dump-path-");
		base.defer(() => root.removeSync());
		const logsDir = path.join(root.path(), `home-${localText}`, ".omp", "logs");
		vi.spyOn(piUtils, "isBunTestRuntime").mockReturnValue(false);
		vi.spyOn(piUtils, "getLogsDir").mockReturnValue(logsDir);
		mockSchedulerWaitWithClock();
		vi.spyOn(Math, "random").mockReturnValue(0.5);

		const { session } = base.create({
			model: { ...MODEL, baseUrl: server.url.toString().replace(/\/$/, "") },
			streamFn: streamSimple,
		});
		const retryStarts: Extract<AgentSessionEvent, { type: "auto_retry_start" }>[] = [];
		const turns: AssistantMessage[] = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStarts.push(event);
			if (event.type === "message_end" && event.message.role === "assistant") {
				turns.push(structuredClone(event.message));
			}
		});
		await session.prompt("Summarize the repository");
		await session.waitForIdle();
		vi.restoreAllMocks();

		// The instrument: omp dumped the rejected request under the path and named it in the error it shows.
		expect((await fs.readdir(path.join(logsDir, "http-400-requests"))).length).toBeGreaterThan(0);
		const failed = turns.find(turn => turn.stopReason === "error");
		expect(failed?.errorMessage).toContain(`home-${localText}`);
		// The retry row's label reads the failed turn's classification text from the event it gets.
		for (const start of retryStarts) {
			expect(start.errorMessage).toContain(`home-${localText}`);
			expect(start.errorClassificationMessage).toBeDefined();
			expect(start.errorClassificationMessage).toBe(failed?.errorClassificationMessage);
		}

		return { requests, retryDelays: retryStarts.map(start => start.delayMs), stopReason: turns.at(-1)?.stopReason };
	}

	it.each([
		// Retry-hint extraction: a one-hour hint, which retry.maxDelayMs then refused.
		["a retry hint", "retry-after-ms=3600000"],
		// The context-overflow check vetoed the retry.
		["an overflow phrase", "prompt is too long"],
		// The rate-limit reason raised the wait to the capacity backoff.
		["a capacity marker", "MODEL_CAPACITY_EXHAUSTED"],
	])(
		"retries a decode-fault 400 as the plain path does when the logs path carries %s",
		async (_label, localText) => {
			const reply = (n: number) =>
				n === 1 ? Response.json(DECODE_FAULT_BODY, { status: 400 }) : recoveredResponse();
			const plain = await promptWithDumpsUnder("plain", reply);
			expect(plain).toMatchObject({ requests: 2, stopReason: "stop" });
			expect(plain.retryDelays).toHaveLength(1);

			expect(await promptWithDumpsUnder(localText, reply)).toEqual(plain);
		},
		30_000,
	);

	it.each([
		["no decision text", "plain"],
		// Each row is one classifier family that makes a 400 retriable.
		["a concurrency cap", "Concurrent requests limit reached"],
		["an empty-response marker", "thought-only response without final output"],
		["a decode-fault marker", "floating point nan detected in generation"],
	])(
		"fails a request-validation 400 at once when the logs path carries %s",
		async (_label, localText) => {
			const outcome = await promptWithDumpsUnder(localText, () =>
				Response.json(INVALID_REQUEST_BODY, { status: 400 }),
			);

			expect(outcome).toEqual({ requests: 1, retryDelays: [], stopReason: "error" });
		},
		30_000,
	);
});
