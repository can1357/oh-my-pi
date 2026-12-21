import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
	Api,
	ApiKeyResolver,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Context,
	Model,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import {
	type BenchCommandArgs,
	type BenchDependencies,
	runBenchCommand,
} from "@oh-my-pi/pi-coding-agent/cli/bench-cli";
import type { BenchModelRegistry } from "@oh-my-pi/pi-coding-agent/cli/bench-runtime";

const model = {
	provider: "openai",
	id: "gpt-cache-test",
	name: "gpt-cache-test",
	api: "openai-responses",
	maxTokens: 4096,
	contextWindow: 128_000,
} as unknown as Model<Api>;

const registry: BenchModelRegistry = {
	getAll: () => [model],
	getAvailable: () => [model],
	getApiKey: async () => "sk-test",
	resolver: () => (() => Promise.resolve("sk-test")) as unknown as ApiKeyResolver,
};
const PREFIX_MARKER = "\n\nPrompt-cache benchmark namespace:";

function stream(message: AssistantMessage, start?: () => Promise<void>, done?: () => void) {
	const iterator = (async function* () {
		await start?.();
		yield { type: "text_delta", delta: "ok" } as unknown as AssistantMessageEvent;
		done?.();
		yield { type: "done", message } as unknown as AssistantMessageEvent;
	})();
	return Object.assign(iterator, { result: async () => message }) as unknown as AssistantMessageEventStream;
}

function message(cacheRead = 0, cacheWrite = 0): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		stopReason: "stop",
		usage: {
			input: 20,
			output: 2,
			cacheRead,
			cacheWrite,
			totalTokens: 22 + cacheRead + cacheWrite,
			cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, total: 4 },
		},
		duration: 20,
		ttft: 5,
	} as unknown as AssistantMessage;
}

interface StreamHooks {
	/** Skip `onPayload`, as a gateway hiding the request body would. */
	hidePayload?: boolean;
	response?: (index: number) => { status: number; requestId: string; headers: Record<string, string> };
	cache?: (index: number) => [read: number, write: number];
}

/** Runs the bench with recording defaults; `deps` overrides any of them. */
async function bench(flags: BenchCommandArgs["flags"], hooks: StreamHooks = {}, deps: BenchDependencies = {}) {
	let id = 0;
	let stdout = "";
	const calls: Array<{ context: Context; options: SimpleStreamOptions }> = [];
	const summary = await runBenchCommand(
		{ models: ["openai/gpt-cache-test"], flags },
		{
			createRuntime: async () => ({ modelRegistry: registry, close: () => {} }),
			randomSessionId: () => `session-${++id}`,
			writeStdout: text => {
				stdout += text;
			},
			writeStderr: () => {},
			setExitCode: () => {},
			stdoutIsTTY: false,
			streamSimple: (_model, context, options) => {
				const index = calls.push({ context, options: options! }) - 1;
				if (!hooks.hidePayload) void options?.onPayload?.({ input: context.messages });
				const response = hooks.response?.(index);
				if (response) void options?.onResponse?.(response);
				return stream(message(...(hooks.cache?.(index) ?? [0, 0])));
			},
			...deps,
		},
	);
	const prefixes = calls.map(call => call.context.messages[0]?.content as string);
	return { summary, stdout, calls, prefixes };
}
/** Cold writes the cache, warm reads it. */
const coldWarm = (index: number): [number, number] => (index % 2 === 0 ? [0, 100] : [100, 0]);

describe("bench cache mode", () => {
	it("splits the cache breakpoint prefix from each variable suffix with native OMP messages", async () => {
		const { summary, stdout, calls } = await bench(
			{ cache: true, json: true },
			{
				cache: coldWarm,
				response: index => ({
					status: 200,
					requestId: `request-${index}`,
					headers: index === 1 ? { "cf-aig-cache-status": "HIT" } : ({} as Record<string, string>),
				}),
			},
		);
		expect([summary.runs, summary.maxTokens, summary.cache]).toEqual([2, 64, { pairs: 1, concurrency: 1 }]);
		const [cold, warm] = calls.map(call => call.options);
		expect(cold.promptCacheKey).toBe(warm.promptCacheKey);
		expect(cold.apiKey).toBe(warm.apiKey);
		expect(cold.sessionId).toBe(warm.sessionId);
		expect(cold.providerSessionState).not.toBe(warm.providerSessionState);
		for (const options of [cold, warm]) {
			expect(options.providerSessionState?.size).toBe(0);
			expect(options.statefulResponses).toBe(false);
		}
		expect(cold.headers).toBeUndefined();
		const [coldMessages, warmMessages] = calls.map(call => call.context.messages);
		expect(coldMessages[0]?.content).toBe(warmMessages[0]?.content);
		expect(coldMessages.slice(1).map(m => m.content)).toEqual(["Cache benchmark suffix A."]);
		expect(warmMessages.slice(1).map(m => m.content)).toEqual(["Cache benchmark suffix B."]);
		const pair = summary.models[0]?.cachePairs?.[0];
		expect(pair?.cold.observations).toEqual(["prompt_cache_write_observed"]);
		expect(pair?.warm.observations).toEqual(["prompt_cache_read_observed", "response_cache_hit_observed"]);
		expect(pair?.payloadStructureStable).toBe(true);
		expect(pair?.coldAlreadyWarm).toBe(false);
		for (const secret of ["Prompt-cache benchmark stable prefix", "bench-cache:", "Cache benchmark suffix"]) {
			expect(stdout).not.toContain(secret);
		}
	});

	it("keeps pi-native credential affinity while marking gateway-hidden payload diagnostics unavailable", async () => {
		const piNative = { ...model, transport: "pi-native" } as unknown as Model<Api>;
		const { summary, calls } = await bench(
			{ cache: true, json: true },
			{
				hidePayload: true,
				response: index => ({
					status: 200,
					requestId: `gateway-request-${index}`,
					headers: { "x-request-id": `gateway-request-${index}` },
				}),
			},
			{ createRuntime: async () => ({ modelRegistry: { ...registry, getAll: () => [piNative] }, close: () => {} }) },
		);
		const [cold, warm] = calls.map(call => call.options);
		expect(cold.sessionId).toBe(warm.sessionId);
		expect(cold.promptCacheKey).toBe(warm.promptCacheKey);
		expect(cold.providerSessionState).not.toBe(warm.providerSessionState);
		const pair = summary.models[0]?.cachePairs?.[0];
		expect(pair?.payloadStructureStable).toBe("unavailable");
		expect([pair?.cold.requestIdObserved, pair?.warm.requestIdObserved]).toEqual([true, true]);
		expect(pair?.cold.observations).toEqual(["no_provider_proof"]);
		expect(pair?.warm.observations).toEqual(["no_provider_proof"]);
	});

	it("rejects Codex Responses cache mode before credentials or requests can imply independent pairs", async () => {
		const codexModel = {
			...model,
			provider: "openai-codex",
			id: "gpt-cache-codex-test",
			api: "openai-codex-responses",
		} as unknown as Model<Api>;
		let credentialLookups = 0;
		await expect(
			runBenchCommand(
				{ models: ["openai-codex/gpt-cache-codex-test"], flags: { cache: true } },
				{
					createRuntime: async () => ({
						modelRegistry: {
							...registry,
							getAll: () => [codexModel],
							getApiKey: async () => {
								credentialLookups++;
								return "sk-test";
							},
						},
						close: () => {},
					}),
					streamSimple: () => {
						throw new Error("Codex cache mode must reject before issuing a request");
					},
				},
			),
		).rejects.toThrow(
			"--cache is not supported for openai-codex-responses because Codex WebSocket chaining cannot produce independent prompt-cache pairs",
		);
		expect(credentialLookups).toBe(0);
	});

	it("gives every pair a private stable namespace and flags a prewarmed cold request", async () => {
		const { summary, stdout, calls, prefixes } = await bench(
			{ cache: true, cachePairs: 2 },
			{ cache: index => [index === 2 ? 100 : 0, index % 2 === 0 ? 100 : 0] },
		);
		const keys = calls.map(call => call.options.promptCacheKey);
		expect(prefixes[0]).toBe(prefixes[1]);
		expect(prefixes[2]).toBe(prefixes[3]);
		expect(prefixes[0]).not.toBe(prefixes[2]);
		expect(keys[0]).toBe(keys[1]);
		expect(keys[2]).toBe(keys[3]);
		expect(keys[0]).not.toBe(keys[2]);
		expect(summary.models[0]?.cachePairs?.map(pair => pair.coldAlreadyWarm)).toEqual([false, true]);
		expect(stdout).toContain("cold (already warm)");
	});

	it("overlaps cache cold requests while preserving phase ordering and pair affinity", async () => {
		const calls: Array<{ phase: string; cacheKey: string; sessionId?: string; apiKey?: unknown; prefix: string }> =
			[];
		const coldCompleted = new Set<string>();
		const bothColdsStarted = Promise.withResolvers<void>();
		const releaseColds = Promise.withResolvers<void>();
		let coldInFlight = 0;
		let maxColdInFlight = 0;
		const benchmark = bench(
			{ cache: true, cachePairs: 2, cacheConcurrency: 2, json: true },
			{},
			{
				streamSimple: (_model, context, options) => {
					const cacheKey = options!.promptCacheKey!;
					const phase = context.messages[1]?.content === "Cache benchmark suffix B." ? "warm" : "cold";
					const { sessionId, apiKey } = options!;
					calls.push({ phase, cacheKey, sessionId, apiKey, prefix: context.messages[0]?.content as string });
					if (phase === "warm") {
						expect(coldCompleted.has(cacheKey)).toBe(true);
						return stream(message(100, 0));
					}
					return stream(
						message(0, 100),
						async () => {
							maxColdInFlight = Math.max(maxColdInFlight, ++coldInFlight);
							if (coldInFlight === 2) bothColdsStarted.resolve();
							await releaseColds.promise;
							coldInFlight--;
						},
						() => coldCompleted.add(cacheKey),
					);
				},
			},
		);
		await bothColdsStarted.promise;
		releaseColds.resolve();
		const { summary } = await benchmark;

		expect(maxColdInFlight).toBe(2);
		expect(summary.cache).toEqual({ pairs: 2, concurrency: 2 });
		expect(calls).toHaveLength(4);
		const keys = new Set(calls.map(call => call.cacheKey));
		expect(keys.size).toBe(2);
		for (const key of keys) {
			const [cold, warm] = ["cold", "warm"].map(phase => calls.find(c => c.cacheKey === key && c.phase === phase)!);
			expect([warm.sessionId, warm.apiKey, warm.prefix]).toEqual([cold.sessionId, cold.apiKey, cold.prefix]);
		}
		expect(new Set(calls.filter(call => call.phase === "cold").map(call => call.prefix)).size).toBe(2);
	});

	it("prints cold and warm cache token breakdowns and cost for human output", async () => {
		const output = Bun.stripANSI((await bench({ cache: true }, { cache: coldWarm })).stdout);
		expect(output).toContain(
			"cold prompt_cache_write_observed input 20 cache-read 0 cache-write 100 output 2 total 122 cost $4.00",
		);
		expect(output).toContain(
			"warm prompt_cache_read_observed input 20 cache-read 100 cache-write 0 output 2 total 122 cost $4.00",
		);
		for (const metric of ["TTFT", "duration", "throughput"]) expect(output).toContain(metric);
	});

	it("keeps normal defaults and requires explicit cache concurrency", async () => {
		let active = 0;
		let maxActive = 0;
		let started = 0;
		const release = Promise.withResolvers<void>();
		const { summary } = await bench(
			{ json: true },
			{},
			{
				streamSimple: () =>
					stream(message(), async () => {
						maxActive = Math.max(maxActive, ++active);
						if (++started === 4) release.resolve();
						await release.promise;
						active--;
					}),
			},
		);
		expect([summary.runs, summary.maxTokens, summary.profile, maxActive]).toEqual([10, undefined, "chat", 4]);
		await expect(bench({ cache: true, par: 2 })).rejects.toThrow("--cache-concurrency");
	});

	it("reads only the configured prefix bytes without exposing the file", async () => {
		const reads: Array<[string, number]> = [];
		const { stdout, prefixes } = await bench(
			{ cache: true, cachePrefixFile: "private-prefix.txt", cachePrefixBytes: 5, json: true },
			{},
			{
				readTextFile: async (file, maxBytes) => {
					reads.push([file, maxBytes]);
					return "ab😀cd";
				},
			},
		);
		expect(reads).toEqual([["private-prefix.txt", 5]]);
		expect(stdout).not.toContain("ab😀cd");
		expect(prefixes[0]).toBe(prefixes[1]);
		expect(prefixes[0]).toStartWith(`ab${PREFIX_MARKER}`);
	});

	it.each([
		["truncates at a UTF-8 boundary before decoding", "ab😀cd", 3, "ab"],
		[
			"preserves significant whitespace and replacement patterns",
			"line one  \n\n\n$& $' $` $$ line two\t\n",
			128,
			"line one  \n\n\n$& $' $` $$ line two\t\n",
		],
	])("default prefix-file reader %s", async (_name, content, cachePrefixBytes, expected) => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bench-cache-prefix-"));
		const prefixPath = path.join(tempDir, "prefix.txt");
		await Bun.write(prefixPath, content);
		try {
			const { prefixes } = await bench({ cache: true, cachePrefixFile: prefixPath, cachePrefixBytes, json: true });
			expect(prefixes).toHaveLength(2);
			expect(prefixes[0]).toBe(prefixes[1]);
			expect(prefixes[0]).toStartWith(`${expected}${PREFIX_MARKER}`);
		} finally {
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("does not turn zero cache counters into a miss", async () => {
		const pair = (await bench({ cache: true, json: true })).summary.models[0]?.cachePairs?.[0];
		expect(pair?.cold.observations).toEqual(["no_provider_proof"]);
		expect(pair?.warm.observations).toEqual(["no_provider_proof"]);
	});
});
