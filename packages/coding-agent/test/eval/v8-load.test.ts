import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeV8IsolatesByOwner, hasLiveV8Isolate } from "@oh-my-pi/pi-coding-agent/eval/v8/context-manager";
import { resolveV8KernelIdentity } from "@oh-my-pi/pi-coding-agent/eval/v8/index";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { resolveV8EvalBinary } from "@oh-my-pi/pi-natives/v8-eval";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const hasV8Binary = resolveV8EvalBinary() !== null;

interface MockToolSpec {
	name: string;
	execute: (id: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<AgentToolResult<unknown>>;
}

/**
 * Parallel load and stress suite for the V8 sandbox evaluator (`omp-v8-eval` +
 * `context-manager.ts` + `host-bridge.ts` + `module-loader.ts`).
 *
 * Exercises multi-isolate fan-out, same-session burst queueing & queued-cell aborts,
 * high-concurrency intra-cell host bridge correlation & backpressure (`> 64` in-flight),
 * mixed timeout/error/reset chaos alongside healthy isolates, and rapid lifecycle churn.
 */
describe.skipIf(!hasV8Binary)("V8 sandbox parallel load tests", () => {
	let root: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let originalAgentDir: string;
	let testSeq = 0;
	let callSeq = 0;
	let activeOwners: string[] = [];

	beforeAll(async () => {
		root = TempDir.createSync("@omp-v8-load-");
		authStorage = await AuthStorage.create(path.join(root.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
		root.removeSync();
	});

	beforeEach(() => {
		originalAgentDir = getAgentDir();
		activeOwners = [];
		const agentDir = path.join(root.path(), `agent-${++testSeq}`);
		fs.mkdirSync(agentDir, { recursive: true });
		setAgentDir(agentDir);
	});

	afterEach(async () => {
		await Promise.all(activeOwners.map(ownerId => disposeV8IsolatesByOwner(ownerId)));
		activeOwners = [];
		setAgentDir(originalAgentDir);
	});

	function createWorkerSession(options: {
		workerName: string;
		ownerId?: string;
		settings?: Record<string, unknown>;
		extraTools?: MockToolSpec[];
	}) {
		const ownerId = options.ownerId ?? `v8-load-owner-${testSeq}-${options.workerName}`;
		if (!activeOwners.includes(ownerId)) activeOwners.push(ownerId);
		const sessionId = `v8-load-session-${testSeq}-${options.workerName}`;
		const workRoot = path.join(root.path(), `work-${testSeq}-${options.workerName}`);
		const cwd = path.join(workRoot, "cwd");
		const artifactsDir = path.join(workRoot, "artifacts");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(artifactsDir, { recursive: true });

		const settings = Settings.isolated({
			"eval.v8": true,
			...(options.settings ?? { "tools.approvalMode": "yolo" }),
		});
		const sessionManager = SessionManager.inMemory(cwd);
		const runner = new ExtensionRunner([], new ExtensionRuntime(), getAgentDir(), sessionManager, modelRegistry);
		runner.initialize(
			{} as Parameters<ExtensionRunner["initialize"]>[0],
			{} as Parameters<ExtensionRunner["initialize"]>[1],
			undefined,
			{ select: async () => "Approve" } as unknown as ExtensionUIContext,
		);

		const wrappedTools = new Map<string, AgentTool>();
		const context = {
			sessionManager,
			modelRegistry,
			settings,
		} as unknown as AgentToolContext;

		const toolSession: ToolSession = {
			cwd,
			hasUI: true,
			settings,
			getAgentId: () => ownerId,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getSessionId: () => sessionId,
			getEvalSessionId: () => sessionId,
			getEvalKernelOwnerId: () => ownerId,
			getArtifactsDir: () => artifactsDir,
			getToolContext: () => context,
			getToolByName: name => wrappedTools.get(name),
			getToolForEvalBridge: name => wrappedTools.get(name),
		};

		wrappedTools.set("eval", new ExtensionToolWrapper(new EvalTool(toolSession) as unknown as AgentTool, runner));
		wrappedTools.set("read", new ExtensionToolWrapper(new ReadTool(toolSession) as unknown as AgentTool, runner));
		wrappedTools.set("write", new ExtensionToolWrapper(new WriteTool(toolSession) as unknown as AgentTool, runner));

		for (const mock of options.extraTools ?? []) {
			const mockAgentTool: AgentTool = {
				name: mock.name,
				label: mock.name,
				description: `Mock ${mock.name}`,
				parameters: {} as AgentTool["parameters"],
				approval: "read",
				execute: (id, args, signal) => mock.execute(id, (args ?? {}) as Record<string, unknown>, signal),
			};
			wrappedTools.set(mock.name, new ExtensionToolWrapper(mockAgentTool, runner));
		}

		const evalWrapper = wrappedTools.get("eval")!;
		const sessionKey = resolveV8KernelIdentity(toolSession).sessionKey;
		return {
			ownerId,
			sessionId,
			sessionKey,
			cwd,
			toolSession,
			run: (code: string, extra?: Partial<{ timeout: number; reset: boolean; id: string; signal: AbortSignal }>) => {
				const { id, signal, ...params } = extra ?? {};
				return evalWrapper.execute(
					id ?? `v8-load-cell-${++callSeq}`,
					{ language: "v8", code, ...params },
					signal,
					undefined,
					context,
				);
			},
		};
	}

	function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
		return result.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
			.map(c => c.text)
			.join("\n");
	}

	it("runs 16 independent V8 isolates concurrently with CPU, YAML/JSONL, node:path, local:// I/O, and async tool calls without cross-session bleed", async () => {
		const WORKER_COUNT = 16;
		const ROUNDS = 3;

		const workers = Array.from({ length: WORKER_COUNT }, (_, idx) =>
			createWorkerSession({
				workerName: `multi-${idx}`,
				extraTools: [
					{
						name: "echo",
						execute: async (_id, args) => {
							// Deterministic staggered async latency so replies arrive out of order across isolates
							const delayMs = ((Number(args.worker ?? 0) * 7 + Number(args.round ?? 0) * 5) % 13) + 1;
							await Bun.sleep(delayMs);
							return {
								content: [{ type: "text", text: `w${args.worker}:r${args.round}:${args.token}` }],
								details: { worker: args.worker, round: args.round },
							};
						},
					},
				],
			}),
		);

		const outcomes = await Promise.all(
			workers.map(async (w, idx) => {
				// Cell 1: establish isolate-private state + local:// file + virtual node:path + YAML/JSONL
				const initRes = await w.run(`
						import * as path from "node:path";
						const workerId = ${idx};
						const secret = "iso-${idx}-secret";
						env("WORKER_ID", String(workerId));
						let acc = 0;
						const yamlDoc = YAML.parse("worker: ${idx}\\nitems:\\n  - a\\n  - b\\n");
						const jsonlRows = JSONL.parse('{"w":${idx},"n":1}\\n{"w":${idx},"n":2}');
						await write("local://state.txt", path.join("w", String(workerId), secret));
						return JSON.stringify({ workerId, items: yamlDoc.items.length, rows: jsonlRows.length });
					`);
				expect(initRes.isError ? resultText(initRes) : null).toBeNull();

				// Rounds 2..4: run stateful compute + async tool call + verify no sibling leaked into env/local/globals
				const roundResults: Array<{
					workerId: number;
					acc: number;
					echo: string;
					localVal: string;
					envId: string;
				}> = [];
				for (let round = 1; round <= ROUNDS; round++) {
					const r = await w.run(`
							// Deterministic CPU mix (sieve-like sum)
							let sum = 0;
							for (let i = 1; i <= 2000; i++) sum += (i * (workerId + 1) + ${round}) % 97;
							acc += sum;
							const echoed = await tool.echo({ worker: workerId, round: ${round}, token: secret });
							const localVal = await read("local://state.txt");
							return JSON.stringify({
								workerId,
								acc,
								echo: echoed.text,
								localVal,
								envId: env("WORKER_ID"),
							});
						`);
					expect(r.isError ? resultText(r) : null).toBeNull();
					roundResults.push(JSON.parse(resultText(r).trim()));
				}
				return { idx, roundResults, live: hasLiveV8Isolate(w.sessionKey) };
			}),
		);

		for (const { idx, roundResults, live } of outcomes) {
			expect(live).toBe(true);
			expect(roundResults).toHaveLength(ROUNDS);
			let expectedAcc = 0;
			for (let round = 1; round <= ROUNDS; round++) {
				for (let i = 1; i <= 2000; i++) expectedAcc += (i * (idx + 1) + round) % 97;
				const got = roundResults[round - 1]!;
				expect(got).toEqual({
					workerId: idx,
					acc: expectedAcc,
					echo: `w${idx}:r${round}:iso-${idx}-secret`,
					localVal: `w/${idx}/iso-${idx}-secret`,
					envId: String(idx),
				});
			}
		}
	}, 30_000);

	it("strictly serializes a 24-cell concurrent burst into one V8 session and aborts a queued cell cleanly without poisoning neighbors", async () => {
		const cell0Holding = Promise.withResolvers<void>();
		const releaseCell0 = Promise.withResolvers<void>();
		const w = createWorkerSession({
			workerName: "same-session-burst",
			extraTools: [
				{
					name: "tick",
					execute: async (_id, args) => {
						if (args.seq === 0) {
							cell0Holding.resolve();
							await releaseCell0.promise;
						} else {
							await Bun.sleep(2);
						}
						return { content: [{ type: "text", text: `tick:${args.seq}` }], details: { seq: args.seq } };
					},
				},
			],
		});

		const seed = await w.run("let count = 0; const seen = []; 'seeded'");
		expect(seed.isError ? resultText(seed) : null).toBeNull();

		// Start cell #0 and wait until it deterministically holds the per-session isolate lock
		const cell0Promise = w.run(`
				const myBefore = count;
				await tool.tick({ seq: 0 });
				count = myBefore + 1;
				seen.push(0);
				return JSON.stringify({ i: 0, count });
			`);
		await cell0Holding.promise;

		// Fire cells #1..#23 concurrently while cell #0 holds the lock; abort cell #12 while queued
		const abortCtrl = new AbortController();
		const BURST = 24;
		const restPromises = Array.from({ length: BURST - 1 }, (_, offset) => {
			const i = offset + 1;
			if (i === 12) {
				return w
					.run(`count += 1000; seen.push("should-not-run"); "aborted-cell"`, { signal: abortCtrl.signal })
					.catch(err => ({
						isError: true,
						content: [{ type: "text", text: String(err instanceof Error ? err.message : err) }],
					}));
			}
			return w.run(`
					const myBefore = count;
					await tool.tick({ seq: ${i} });
					count = myBefore + 1;
					seen.push(${i});
					return JSON.stringify({ i: ${i}, count });
				`);
		});

		// Wait briefly for queued cells to enqueue behind cell #0, abort cell #12, then release cell #0
		await Bun.sleep(20);
		abortCtrl.abort(new Error("cancelled queued burst cell"));
		releaseCell0.resolve();

		const settled = await Promise.all([cell0Promise, ...restPromises]);
		const abortedRes = settled[12]!;
		expect(abortedRes.isError).toBe(true);
		expect(resultText(abortedRes)).toMatch(/aborted|cancelled/i);

		const succeededCounts: number[] = [];
		for (let i = 0; i < BURST; i++) {
			if (i === 12) continue;
			const r = settled[i]!;
			expect(r.isError ? resultText(r) : null).toBeNull();
			const parsed = JSON.parse(resultText(r).trim()) as { i: number; count: number };
			expect(parsed.i).toBe(i);
			succeededCounts.push(parsed.count);
		}
		// Every non-aborted cell saw a strictly sequential counter with zero lost increments
		expect(succeededCounts.sort((a, b) => a - b)).toEqual(Array.from({ length: BURST - 1 }, (_, idx) => idx + 1));

		const verify = await w.run(
			"JSON.stringify({ count, len: seen.length, hasAborted: seen.includes('should-not-run') })",
		);
		expect(verify.isError ? resultText(verify) : null).toBeNull();
		expect(JSON.parse(resultText(verify).trim())).toEqual({
			count: BURST - 1,
			len: BURST - 1,
			hasAborted: false,
		});
	}, 30_000);

	it("correlates 48 concurrent intra-cell host bridge ops with out-of-order replies and enforces the 64 in-flight bridge cap cleanly", async () => {
		let peakConcurrent = 0;
		let activeConcurrent = 0;
		const w = createWorkerSession({
			workerName: "intra-cell-fanout",
			extraTools: [
				{
					name: "jitter",
					execute: async (_id, args) => {
						activeConcurrent++;
						if (activeConcurrent > peakConcurrent) peakConcurrent = activeConcurrent;
						try {
							const idx = Number(args.idx ?? 0);
							// Reverse delay so higher indices finish first (maximum out-of-order settlement)
							const delayMs = args.hold ? 80 : Math.max(1, 25 - (idx % 24));
							await Bun.sleep(delayMs);
							if (args.fail) throw new Error(`boom-${idx}`);
							return {
								content: [{ type: "text", text: `ok:${idx}:${args.payload}` }],
								details: { idx },
							};
						} finally {
							activeConcurrent--;
						}
					},
				},
			],
		});

		// 1. 48 concurrent mixed bridge operations: 32 out-of-order tool calls + 8 distinct local:// writes + 8 contested local:// writes
		const fanoutRes = await w.run(`
				const toolPromises = Array.from({ length: 32 }, (_, idx) =>
					tool.jitter({ idx, payload: "p" + idx, fail: idx % 8 === 7 })
						.then(r => ({ idx, ok: true, text: r.text }))
						.catch(e => ({ idx, ok: false, err: String(e?.message ?? e) }))
				);
				const distinctWrites = Array.from({ length: 8 }, async (_, idx) => {
					const key = "local://fanout-" + idx + ".txt";
					const body = "payload-" + idx + "-" + "x".repeat(1024);
					await write(key, body);
					const back = await read(key);
					return back === body;
				});
				const contestedWrites = Array.from({ length: 8 }, (_, idx) =>
					write("local://contested.txt", idx % 2 === 0 ? "A".repeat(4096) : "B".repeat(64))
				);

				const [toolOut, distinctOk] = await Promise.all([
					Promise.all(toolPromises),
					Promise.all(distinctWrites),
					Promise.all(contestedWrites),
				]);
				const contestedFinal = await read("local://contested.txt");
				const mismatches = [];
				let okCount = 0;
				let failCount = 0;
				for (let idx = 0; idx < 32; idx++) {
					const row = toolOut[idx];
					if (idx % 8 === 7) {
						failCount++;
						if (!row || row.idx !== idx || row.ok !== false || !String(row.err).includes("boom-" + idx)) {
							mismatches.push({ idx, row });
						}
					} else {
						okCount++;
						if (!row || row.idx !== idx || row.ok !== true || row.text !== "ok:" + idx + ":p" + idx) {
							mismatches.push({ idx, row });
						}
					}
				}
				return JSON.stringify({
					total: toolOut.length,
					okCount,
					failCount,
					mismatches,
					allDistinctOk: distinctOk.every(Boolean),
					contestedIntact: contestedFinal === "A".repeat(4096) || contestedFinal === "B".repeat(64),
				});
			`);

		expect(fanoutRes.isError ? resultText(fanoutRes) : null).toBeNull();
		const parsed = JSON.parse(resultText(fanoutRes).trim()) as {
			total: number;
			okCount: number;
			failCount: number;
			mismatches: unknown[];
			allDistinctOk: boolean;
			contestedIntact: boolean;
		};
		expect(parsed).toEqual({
			total: 32,
			okCount: 28,
			failCount: 4,
			mismatches: [],
			allDistinctOk: true,
			contestedIntact: true,
		});
		// Verify calls actually overlapped concurrently rather than serializing 1-by-1
		expect(peakConcurrent).toBeGreaterThanOrEqual(8);

		// 2. Exceeding MAX_V8_INFLIGHT_BRIDGE_CALLS (64) rejects excess calls cleanly without killing the isolate
		const capRes = await w.run(`
				const burst = Array.from({ length: 80 }, (_, idx) =>
					tool.jitter({ idx, hold: true, payload: "cap" })
						.then(() => "ok")
						.catch(e => String(e?.message ?? e))
				);
				const settled = await Promise.all(burst);
				const okCount = settled.filter(s => s === "ok").length;
				const capErrors = settled.filter(s => /too many concurrent|in-flight|limit/i.test(s)).length;
				return JSON.stringify({ okCount, capErrors, total: settled.length });
			`);
		expect(capRes.isError ? resultText(capRes) : null).toBeNull();
		const capParsed = JSON.parse(resultText(capRes).trim()) as {
			okCount: number;
			capErrors: number;
			total: number;
		};
		expect(capParsed.total).toBe(80);
		expect(capParsed.okCount).toBeLessThanOrEqual(64);
		expect(capParsed.capErrors).toBeGreaterThanOrEqual(16);

		// Isolate remains completely healthy after hitting the bridge cap
		const afterCap = await w.run("40 + 2");
		expect(afterCap.isError ? resultText(afterCap) : null).toBeNull();
		expect(resultText(afterCap).trim()).toBe("42");
	}, 30_000);

	it("isolates parallel timeout kills, runtime errors, and mid-flight resets without disturbing healthy sibling isolates", async () => {
		const healthyWorkers = Array.from({ length: 4 }, (_, i) =>
			createWorkerSession({ workerName: `chaos-healthy-${i}` }),
		);
		const timeoutWorkers = Array.from({ length: 3 }, (_, i) =>
			createWorkerSession({ workerName: `chaos-timeout-${i}` }),
		);
		const errorWorkers = Array.from({ length: 3 }, (_, i) => createWorkerSession({ workerName: `chaos-error-${i}` }));
		const resetWorkers = Array.from({ length: 2 }, (_, i) => createWorkerSession({ workerName: `chaos-reset-${i}` }));

		// Seed initial state in every worker in parallel
		await Promise.all([
			...healthyWorkers.map((w, i) => w.run(`const tag = "healthy-${i}"; let n = 0; "ok"`)),
			...timeoutWorkers.map((w, i) => w.run(`const tag = "timeout-${i}"; "ok"`)),
			...errorWorkers.map((w, i) => w.run(`const tag = "error-${i}"; "ok"`)),
			...resetWorkers.map((w, i) => w.run(`const tag = "reset-${i}"; "ok"`)),
		]);

		// Run mixed chaos wave in parallel
		const [healthyOut, timeoutOut, errorOut, resetOut] = await Promise.all([
			Promise.all(
				healthyWorkers.map(async (w, i) => {
					for (let step = 1; step <= 6; step++) {
						const r = await w.run(`n += ${step}; YAML.parse("k: " + n).k`);
						expect(r.isError ? resultText(r) : null).toBeNull();
					}
					const final = await w.run("JSON.stringify({ tag, n })");
					expect(final.isError ? resultText(final) : null).toBeNull();
					return { i, data: JSON.parse(resultText(final).trim()) };
				}),
			),
			Promise.all(
				timeoutWorkers.map(async (w, i) => {
					const hung = await w.run("while (true) {}", { timeout: 1 });
					expect(hung.isError).toBe(true);
					// Next cell restarts cleanly into a fresh isolate (old `tag` gone)
					const recovered = await w.run(`JSON.stringify({ i: ${i}, oldTag: typeof tag, fresh: 7 * 6 })`);
					expect(recovered.isError ? resultText(recovered) : null).toBeNull();
					return JSON.parse(resultText(recovered).trim());
				}),
			),
			Promise.all(
				errorWorkers.map(async (w, i) => {
					const boom = await w.run(`throw new Error("fault-${i}")`);
					expect(boom.isError).toBe(true);
					const badYaml = await w.run('YAML.parse("a: [unclosed")');
					expect(badYaml.isError).toBe(true);
					// Same isolate stays alive with prior `tag` intact
					const after = await w.run("JSON.stringify({ tag, ok: true })");
					expect(after.isError ? resultText(after) : null).toBeNull();
					return JSON.parse(resultText(after).trim());
				}),
			),
			Promise.all(
				resetWorkers.map(async (w, i) => {
					const r = await w.run(`JSON.stringify({ i: ${i}, oldTag: typeof tag })`, { reset: true });
					expect(r.isError ? resultText(r) : null).toBeNull();
					return JSON.parse(resultText(r).trim());
				}),
			),
		]);

		for (const { i, data } of healthyOut) {
			expect(data).toEqual({ tag: `healthy-${i}`, n: 21 });
		}
		for (let i = 0; i < timeoutOut.length; i++) {
			expect(timeoutOut[i]).toEqual({
				i,
				oldTag: expect.stringMatching(/^(?:string|undefined)$/),
				fresh: 42,
			});
		}
		for (let i = 0; i < errorOut.length; i++) {
			expect(errorOut[i]).toEqual({ tag: `error-${i}`, ok: true });
		}
		for (let i = 0; i < resetOut.length; i++) {
			expect(resetOut[i]).toEqual({ i, oldTag: "undefined" });
		}
	}, 30_000);

	it("handles rapid parallel spawn/execute/dispose lifecycle waves without leaking live isolates", async () => {
		const WAVES = 4;
		const PER_WAVE = 8;

		for (let wave = 0; wave < WAVES; wave++) {
			const ownerId = `v8-churn-owner-${testSeq}-wave-${wave}`;
			const workers = Array.from({ length: PER_WAVE }, (_, i) =>
				createWorkerSession({ workerName: `churn-w${wave}-${i}`, ownerId }),
			);

			const results = await Promise.all(
				workers.map(async (w, i) => {
					const r = await w.run(`const x = ${wave} * 100 + ${i}; x`);
					expect(r.isError ? resultText(r) : null).toBeNull();
					return Number(resultText(r).trim());
				}),
			);
			expect(results).toEqual(Array.from({ length: PER_WAVE }, (_, i) => wave * 100 + i));
			for (const w of workers) {
				expect(hasLiveV8Isolate(w.sessionKey)).toBe(true);
			}

			await disposeV8IsolatesByOwner(ownerId);
			for (const w of workers) {
				expect(hasLiveV8Isolate(w.sessionKey)).toBe(false);
			}
		}
	}, 30_000);
});
