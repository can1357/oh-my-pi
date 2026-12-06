import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as piUtils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-9";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

// omp names a rejected request's dump file in the error it shows, and the
// advisor rethrows that text (`Agent.state.error`) when its turn fails. The
// path is local text: a HOME or logs directory can hold any phrase an advisor
// decision keys on. Each test runs a session whose advisor talks to a local
// Responses server that rejects every request, with omp's request dumps written
// under a path that holds one decision's phrase, and requires the advisor to
// decide as it does for a plain path.

const ADVISOR_MODEL = buildModel({
	api: "openai-responses",
	provider: "openai",
	id: "local-advisor-test",
	name: "Local Advisor Test",
	baseUrl: "http://127.0.0.1",
	contextWindow: 200_000,
	maxTokens: 8192,
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} satisfies ModelSpec<"openai-responses">);

// A second model on the same server, for the advisor's fallback chain.
const FALLBACK_MODEL_ID = "local-advisor-fallback";

// A model-side decode fault: a 400 the advisor retries.
const DECODE_FAULT_BODY = { error: { message: "Floating point NaN detected in generation" } };
// A request rejection the advisor drops at once; no word in it marks it permanent.
const REJECTED_REQUEST_BODY = { error: { message: "messages: text content blocks must be non-empty" } };
// A billing-cap body: the host reads it as a usage limit only when it finds the status 402.
const PAYMENT_REQUIRED_BODY = { error: { message: "Payment required to continue this request" } };

/** What the advisor decided about its failed reviews. */
interface Outcome {
	/** Requests the advisor sent, per primary turn. */
	requests: number[];
	/** The advisor runtime's waits before re-prompting. */
	retryDelays: number[];
	/** The advisor host's waits for a provider block. */
	providerWaits: number[];
	/** Usage limits the host marked on the advisor's credential. */
	usageLimitMarks: number;
	/** The advisor's status after the last turn. */
	status: string | undefined;
	/** The models the advisor's host fell back to; set only with a fallback chain. */
	fallbacks?: string[];
	/** Their notices (`retry_fallback_applied`'s reason): what the user, RPC clients and extensions get. */
	notices?: string[];
}

describe("local text in omp's request-dump path", () => {
	const base = useSessionHarness({ anthropic: "test-key", openai: "local-test-key" });
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * `primaryTurns` primary turns, each reviewed by an advisor whose requests a
	 * server answers with a 400 carrying `body`, with omp's rejected-request
	 * dumps (off under the test runner) written under a logs directory whose
	 * path carries `localText`. With `fallbackModelId`, the advisor's fallback
	 * chain names that model, served by the same server.
	 */
	async function advisorWithDumpsUnder(
		localText: string,
		body: unknown,
		primaryTurns = 1,
		fallbackModelId?: string,
	): Promise<Outcome> {
		let requests = 0;
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				await request.text();
				requests++;
				return Response.json(body, { status: 400 });
			},
		});
		base.defer(() => server.stop(true));
		const root = TempDir.createSync("@pi-advisor-dump-path-");
		base.defer(() => root.removeSync());
		const logsDir = path.join(root.path(), `home-${localText}`, ".omp", "logs");
		vi.spyOn(piUtils, "isBunTestRuntime").mockReturnValue(false);
		vi.spyOn(piUtils, "getLogsDir").mockReturnValue(logsDir);
		const providerWaits = mockSchedulerWaitWithClock();
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const retryDelays: number[] = [];
		vi.spyOn(Bun, "sleep").mockImplementation(async (ms: number | Date) => {
			if (typeof ms === "number" && ms > 0) retryDelays.push(ms);
		});

		const baseUrl = server.url.toString().replace(/\/$/, "");
		const model = { ...ADVISOR_MODEL, baseUrl, contextWindow: 200_000, maxTokens: 8192 };
		base.registry.registerProvider("openai", {
			api: "openai-responses",
			apiKey: "local-test-key",
			baseUrl,
			models: fallbackModelId ? [model, { ...model, id: fallbackModelId }] : [model],
		});
		base.defer(() => base.registry.unregisterProvider("openai"));
		const usageLimitMarks = vi
			.spyOn(base.registry.authStorage.limits, "markReached")
			.mockResolvedValue({ switched: false });
		const advisorTurns: AssistantMessage[] = [];
		const advisorStreamFn: StreamFn = (model, context, options) => {
			const response = streamSimple(model, context, options);
			void response.result().then(message => advisorTurns.push(structuredClone(message)));
			return response;
		};
		const { session } = base.create({
			advisorStreamFn,
			settings: {
				"compaction.enabled": false,
				"retry.modelFallback": fallbackModelId !== undefined,
				...(fallbackModelId ? { "retry.fallbackChains": { advisor: [`openai/${fallbackModelId}`] } } : {}),
			},
		});
		const fallbacks: string[] = [];
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type !== "retry_fallback_applied") return;
			fallbacks.push(event.to);
			notices.push(event.reason ?? "");
		});
		session.settings.setModelRole("advisor", `openai/${ADVISOR_MODEL.id}`);
		expect(session.setAdvisorEnabled(true)).toBe(true);

		const advisor = () => session.getAdvisorStatusOverview().advisors[0];
		const perTurn: number[] = [];
		for (let turn = 1; turn <= primaryTurns; turn++) {
			const before = requests;
			await session.prompt(`Primary turn ${turn}`);
			await session.waitForIdle();
			const deadline = Bun.nanoseconds() + 10e9;
			while (advisor()?.backlog !== 0 && advisor()?.status !== "quota_exhausted") {
				if (Bun.nanoseconds() > deadline) throw new Error("The advisor did not settle");
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}
			perTurn.push(requests - before);
		}
		const outcome: Outcome = {
			requests: perTurn,
			retryDelays,
			providerWaits: providerWaits.mock.calls.map(([delayMs]) => delayMs),
			usageLimitMarks: usageLimitMarks.mock.calls.length,
			status: advisor()?.status,
			...(fallbackModelId ? { fallbacks, notices } : {}),
		};
		vi.restoreAllMocks();

		// The instrument: omp dumped the rejected request under the path and named it in the error it shows.
		expect((await fs.readdir(path.join(logsDir, "http-400-requests"))).length).toBeGreaterThan(0);
		const failed = advisorTurns.find(turn => turn.stopReason === "error");
		expect(failed?.errorMessage).toContain(`home-${localText}`);

		return outcome;
	}

	it.each([
		// The runtime's retry wait read the one-hour hint and waited its 30 s cap.
		["a retry hint", "retry-after-ms=3600000"],
		// The quota check paused the advisor until a credential frees.
		["a usage-limit marker", "usage_limit_reached"],
		// The classifier found an overflow and dropped the batch after one try.
		["an overflow phrase", "prompt is too long"],
		// The classifier found a content block and took the refusal path.
		["a content-filter marker", "content_filter"],
	])(
		"retries a decode-fault 400 as the plain path does when the logs path carries %s",
		async (_label, localText) => {
			const plain = await advisorWithDumpsUnder("plain", DECODE_FAULT_BODY);
			expect(plain).toEqual({
				requests: [3],
				retryDelays: [875, 1750],
				providerWaits: [],
				usageLimitMarks: 0,
				status: "error",
			});

			expect(await advisorWithDumpsUnder(localText, DECODE_FAULT_BODY)).toEqual(plain);
		},
		30_000,
	);

	it("halts after the third dropped batch as the plain path does when the logs path carries a permanent-rejection marker", async () => {
		const plain = await advisorWithDumpsUnder("plain", REJECTED_REQUEST_BODY, 4);
		expect(plain).toMatchObject({ requests: [1, 1, 1, 0], usageLimitMarks: 0 });

		expect(await advisorWithDumpsUnder("model_not_found", REJECTED_REQUEST_BODY, 4)).toEqual(plain);
	}, 30_000);

	it("leaves a billing-worded 400 off the credential's usage limits as the plain path does when the logs path carries a 402 status", async () => {
		const plain = await advisorWithDumpsUnder("plain", PAYMENT_REQUIRED_BODY);
		expect(plain).toMatchObject({ requests: [1], usageLimitMarks: 0 });

		expect(await advisorWithDumpsUnder("error=402", PAYMENT_REQUIRED_BODY)).toEqual(plain);
	}, 30_000);

	// The fallback notice reaches the user, RPC clients and extensions, so it shows the text omp
	// shows, dump path included. The fallback itself is a decision: it reads the classification
	// text, where an overflow phrase would veto it.
	it("falls back as the plain path does, with the dump path in the fallback notice, when the logs path carries an overflow phrase", async () => {
		const plain = await advisorWithDumpsUnder("plain", DECODE_FAULT_BODY, 1, FALLBACK_MODEL_ID);
		expect(plain).toMatchObject({
			fallbacks: [`openai/${FALLBACK_MODEL_ID}`],
			notices: [expect.stringContaining("home-plain")],
		});

		expect(await advisorWithDumpsUnder("prompt is too long", DECODE_FAULT_BODY, 1, FALLBACK_MODEL_ID)).toEqual({
			...plain,
			notices: [expect.stringContaining("home-prompt is too long")],
		});
	}, 30_000);
});
