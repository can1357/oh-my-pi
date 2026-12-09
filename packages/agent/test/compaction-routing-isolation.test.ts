import { afterEach, expect, test, vi } from "bun:test";
import { compact, generateSummary, type SummaryOptions } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ProviderSessionState, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { captureFetch, makePreparation, SPLIT_TURN, textReply, TURN_PREFIX_TEXT, userMessage } from "./helpers/tagent2";

const model = getBundledModel("google", "gemini-2.5-flash");
const MAIN = "MAIN";
const SIDE = "MAIN:side:conversation:btw:nonce:0";
const UUID = "[\\da-f]{8}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{4}-[\\da-f]{12}";
const anchoredRoute = new RegExp(`^MAIN:compact:${UUID}$`);
const standaloneRoute = new RegExp(`^compact:${UUID}$`);
const standalonePrefixRoute = new RegExp(`^compact:${UUID}:prefix$`);
const anchoredPrefixRoute = new RegExp(`^MAIN:compact:${UUID}:prefix$`);
const remote = { remoteEnabled: true, remoteEndpoint: "https://remote.invalid/compact" };

/** The provider treats the routing ID as a session row: a prompt using MAIN mutates the live conversation. */
class SessionRows implements ProviderSessionState {
	readonly prompts = new Map<string, string[]>();
	readonly released: string[] = [];
	closed = 0;

	releaseSession(id: string): void {
		this.released.push(id);
		this.prompts.delete(id);
	}

	close(): void {
		this.closed++;
		this.prompts.clear();
	}
}

function statefulProvider(
	answer: (options: SimpleStreamOptions, prompt: string) => AssistantMessage | Promise<AssistantMessage> = options =>
		textReply(options.disableReasoning ? "Display summary" : "Full summary"),
) {
	const state = new SessionRows();
	const requests: SimpleStreamOptions[] = [];
	const completeImpl: NonNullable<SummaryOptions["completeImpl"]> = async (_model, ctx, options) => {
		const { providerSessionState, sessionId } = options;
		requests.push(options);
		if (!providerSessionState || !sessionId) throw new Error("Stateful provider requires a scoped routing ID");
		const prompt = JSON.stringify(ctx.messages);
		providerSessionState.set("stateful-test-provider", state);
		let prompts = state.prompts.get(sessionId);
		if (prompts === undefined) state.prompts.set(sessionId, (prompts = []));
		prompts.push(prompt);
		return answer(options, prompt);
	};
	return { state, requests, completeImpl };
}

function runCompact(options: SummaryOptions, preparation = makePreparation(), signal?: AbortSignal) {
	return compact(preparation, model, "key", undefined, signal, { oneshotRetry: false, ...options });
}

/** Let the local completion promises advance without a time-based delay. */
function afterQueuedJobs(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

function runSummary(options: SummaryOptions) {
	return generateSummary([userMessage("Inspect the logs", 1)], model, 4096, "key", undefined, undefined, undefined, {
		oneshotRetry: false,
		...options,
	});
}

afterEach(() => vi.restoreAllMocks());

test("local history and display summaries reuse a temporary route without sending or releasing MAIN", async () => {
	const { state, requests, completeImpl } = statefulProvider();
	state.prompts.set(MAIN, ["live turn"]);
	const map = new Map([["stateful-test-provider", state]]);
	const result = await runCompact({
		sessionId: MAIN,
		promptCacheKey: "family",
		providerSessionState: map,
		completeImpl,
	});

	expect(result.summary).toContain("Full summary");
	expect(result.shortSummary).toBe("Display summary");
	const id = requests[0]!.sessionId!;
	expect(id).toMatch(anchoredRoute);
	expect(requests.map(request => request.sessionId)).toEqual([id, id]);
	for (const request of requests) {
		expect(request.parentSessionId).toBeUndefined();
		expect(request.promptCacheKey).toBe("family");
		expect(request.providerSessionState).toBe(map);
	}
	expect(state.released).toEqual([id]);
	expect(state.closed).toBe(0);
	expect([...state.prompts]).toEqual([[MAIN, ["live turn"]]]);
});

test.each([SIDE, "MAIN:compact:earlier"])(
	"direct summary does not nest a reserved route in its ID (%s)",
	async sessionId => {
		const { state, requests, completeImpl } = statefulProvider();
		const providerSessionState = new Map([["stateful-test-provider", state]]);
		await runSummary({ sessionId, providerSessionState, completeImpl });

		const id = requests[0]!.sessionId!;
		expect(id).toMatch(standaloneRoute);
		expect(requests[0]?.parentSessionId).toBeUndefined();
		expect(state.released).toEqual([id]);
		expect(state.closed).toBe(0);
	},
);

test("direct local summaries without caller state each release their routes and close their own map's state", async () => {
	const { state, requests, completeImpl } = statefulProvider();
	await runSummary({ completeImpl });
	await runSummary({ completeImpl });

	const [first, second] = requests;
	expect(first?.sessionId).toMatch(standaloneRoute);
	expect(second?.sessionId).toMatch(standaloneRoute);
	expect(first?.sessionId).not.toBe(second?.sessionId);
	expect(first?.providerSessionState).not.toBe(second?.providerSessionState);
	expect(state.released).toEqual([first!.sessionId!, second!.sessionId!]);
	expect(state.closed).toBe(2);
	expect([...state.prompts]).toEqual([]);
});

test("split-turn summaries use distinct routes, even when the caller ID is already a shadow route", async () => {
	const { state, requests, completeImpl } = statefulProvider((options, prompt) =>
		textReply(
			prompt.includes(TURN_PREFIX_TEXT)
				? "Prefix context"
				: options.disableReasoning
					? "Display summary"
					: "Earlier history",
		),
	);
	const result = await runCompact(
		{ sessionId: SIDE, providerSessionState: new Map(), completeImpl },
		makePreparation(SPLIT_TURN),
	);

	expect(result.summary).toContain("Earlier history");
	expect(result.summary).toContain("Prefix context");
	const [history, prefix, short] = requests;
	expect(history?.sessionId).toMatch(standaloneRoute);
	expect(prefix?.sessionId).toMatch(standalonePrefixRoute);
	expect(short?.sessionId).toBe(history?.sessionId);
	expect(state.released).toHaveLength(2);
	expect(state.released).toContain(history!.sessionId!);
	expect(state.released).toContain(prefix!.sessionId!);
	expect([...state.prompts]).toEqual([]);
});

test("an external endpoint leaves only the split-turn prefix on an isolated provider route", async () => {
	const { state, requests, completeImpl } = statefulProvider(() => textReply("Prefix context"));
	const endpoint = captureFetch({ summary: "External summary" });
	const result = await runCompact(
		{ sessionId: MAIN, providerSessionState: new Map(), completeImpl, fetch: endpoint.fetch },
		makePreparation(SPLIT_TURN, remote),
	);

	expect(result.summary).toContain("External summary");
	expect(result.summary).toContain("Prefix context");
	expect(result.shortSummary).toBe("External summary");
	expect(endpoint.requests.map(({ url }) => url)).toEqual([remote.remoteEndpoint, remote.remoteEndpoint]);
	expect(requests).toHaveLength(1);
	const id = requests[0]!.sessionId!;
	expect(id).toMatch(anchoredPrefixRoute);
	expect(state.released).toEqual([id]);
});

test("external-only summaries do not mint or release a provider routing ID", async () => {
	const uuid = vi.spyOn(crypto, "randomUUID");
	const { state, requests, completeImpl } = statefulProvider();
	const providerSessionState = new Map([["stateful-test-provider", state]]);
	const endpoint = captureFetch({ summary: "External summary" });
	const options = { sessionId: MAIN, providerSessionState, completeImpl, fetch: endpoint.fetch };

	await runCompact(options, makePreparation({}, remote));
	await runSummary({ ...options, remoteEndpoint: remote.remoteEndpoint });

	expect(endpoint.requests).toHaveLength(3);
	expect(requests).toHaveLength(0);
	expect(uuid).not.toHaveBeenCalled();
	expect(state.released).toEqual([]);
	expect(state.closed).toBe(0);
});

test.each(["provider failure", "caller abort"] as const)(
	"split-turn routes are released only after both requests settle on %s",
	async mode => {
		const controller = new AbortController();
		const fail = Promise.withResolvers<void>();
		const drain = Promise.withResolvers<void>();
		const failure = new Error("Prefix service unavailable");
		const { state, requests, completeImpl } = statefulProvider(async (_options, prompt) => {
			if (prompt.includes(TURN_PREFIX_TEXT)) {
				await fail.promise;
				if (mode === "provider failure") throw failure;
				return textReply("Partial prefix", "aborted");
			}
			await drain.promise;
			return textReply("Partial history", "aborted");
		});
		const outcome = runCompact(
			{ sessionId: MAIN, completeImpl },
			makePreparation(SPLIT_TURN),
			controller.signal,
		).catch((error: unknown) => error);

		try {
			await afterQueuedJobs();
			const [history, prefix] = requests;
			expect(history?.sessionId).toMatch(anchoredRoute);
			expect(prefix?.sessionId).toMatch(anchoredPrefixRoute);
			expect(prefix?.providerSessionState).toBe(history?.providerSessionState);
			if (mode === "caller abort") controller.abort(failure);
			fail.resolve();
			await afterQueuedJobs();
			expect(history?.signal?.reason).toBe(failure);
			expect(state.released).toEqual([]);
			drain.resolve();

			const error = await outcome;
			if (mode === "provider failure") expect(error).toBe(failure);
			else expect(error).toMatchObject({ name: "AbortError", cause: failure });
			expect(state.released).toHaveLength(2);
			expect(state.released).toContain(history!.sessionId!);
			expect(state.released).toContain(prefix!.sessionId!);
			expect(state.closed).toBe(1);
		} finally {
			fail.resolve();
			drain.resolve();
			await outcome;
		}
	},
);

test("an aborted prefix-only request fails compaction without starting a display summary", async () => {
	const { state, requests, completeImpl } = statefulProvider(() => textReply("Partial prefix", "aborted"));
	const run = runCompact(
		{ sessionId: MAIN, completeImpl },
		makePreparation({ ...SPLIT_TURN, messagesToSummarize: [] }),
	);

	await expect(run).rejects.toMatchObject({ name: "AbortError" });
	expect(requests).toHaveLength(1);
	const id = requests[0]!.sessionId!;
	expect(id).toMatch(anchoredPrefixRoute);
	expect(state.released).toEqual([id]);
	expect(state.closed).toBe(1);
});

test("direct summary keeps the provider error and still releases and closes later states if cleanup throws", async () => {
	const failure = new Error("Summary connection failed");
	const { state, requests, completeImpl } = statefulProvider(() => {
		throw failure;
	});
	const cleanup: string[] = [];
	const run = runSummary({
		completeImpl: (model, ctx, options) => {
			options.providerSessionState?.set("broken-state", {
				releaseSession: id => {
					cleanup.push(id);
					throw new Error("Release failed");
				},
				close: () => {
					cleanup.push("close");
					throw new Error("Close failed");
				},
			});
			return completeImpl(model, ctx, options);
		},
	});

	expect(await run.catch((error: unknown) => error)).toBe(failure);
	const id = requests[0]!.sessionId!;
	expect(cleanup).toEqual([id, "close"]);
	expect(state.released).toEqual([id]);
	expect(state.closed).toBe(1);
});
