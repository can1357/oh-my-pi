/**
 * Uniform-priority FIFO (the pre-priority behavior: every request the same
 * level, arrival order) against strict `requestPriority` queueing
 * (foreground 1, background 0) on one saturated provider lane, plus the
 * scheduler's own cost. One lane of limit 1 stands in for one subscription
 * credential; the workload is fixed and the queue is fully loaded before
 * anything drains, so grant ORDER is deterministic — only the wall-clock
 * numbers are measured, and they describe THIS synthetic workload only: no
 * extrapolation to live provider latency (whose service times and arrival
 * patterns differ) is supported by this bench.
 *
 * Run: bun bench/provider-slot-priority.bench.ts
 */
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context } from "@oh-my-pi/pi-ai/types";

/** Simulated per-request service time (stream duration) once the slot is held. */
const SERVICE_MS = 1;
const REQUESTS = 240;
/** Every Nth request is foreground; the rest are background. */
const FOREGROUND_EVERY = 6;
const MEASURE_RUNS = 5;

interface Sample {
	foreground: boolean;
	enqueueAt: number;
	grantAt: number;
	doneAt: number;
}

function contextFor(tag: string): Context {
	return { systemPrompt: [], messages: [{ role: "user", content: tag, timestamp: 0 }] };
}

function median(values: number[]): number {
	return values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
}

function p90(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))]!;
}

function fmt(value: number): string {
	return value >= 100 ? value.toFixed(0) : value.toFixed(1);
}

/**
 * One loaded-lane run: a starter request takes the slot and parks; every
 * workload request is enqueued behind it; the starter then releases and the
 * lane drains. `mode` selects uniform priority (FIFO) or foreground/background.
 */
async function loadedLaneRun(mode: "fifo" | "priority"): Promise<{
	samples: Sample[];
	totalMs: number;
	cpuMs: number;
}> {
	const samples = new Map<string, Sample>();
	const started = Promise.withResolvers<void>();
	const releaseStarter = Promise.withResolvers<void>();
	const model = createMockModel({
		provider: "bench",
		handler: async ctx => {
			const tag = String((ctx.messages[0] as { content: string }).content);
			if (tag === "starter") {
				started.resolve();
				await releaseStarter.promise;
			} else {
				const sample = samples.get(tag);
				if (sample) sample.grantAt = performance.now();
				await Bun.sleep(SERVICE_MS);
			}
			return { content: [{ type: "text", text: "ok" }] };
		},
	});
	const dispatch = (tag: string, priority?: number): Promise<void> =>
		streamSimple(model, contextFor(tag), {
			maxInFlightRequests: { bench: 1 },
			...(priority === undefined ? {} : { requestPriority: priority }),
		})
			.result()
			.then(() => {
				const sample = samples.get(tag);
				if (sample) sample.doneAt = performance.now();
			});

	const beforeCpu = process.cpuUsage();
	const starter = dispatch("starter");
	await started.promise;
	const inFlight: Array<Promise<void>> = [];
	for (let i = 0; i < REQUESTS; i++) {
		const foreground = i % FOREGROUND_EVERY === 0;
		const tag = `req-${i}`;
		samples.set(tag, { foreground, enqueueAt: performance.now(), grantAt: NaN, doneAt: NaN });
		inFlight.push(dispatch(tag, mode === "priority" ? (foreground ? 1 : 0) : undefined));
	}
	releaseStarter.resolve();
	await Promise.all([...inFlight, starter]);
	const usage = process.cpuUsage(beforeCpu);
	const list = [...samples.values()];
	return {
		samples: list,
		totalMs: Math.max(...list.map(sample => sample.doneAt)) - Math.min(...list.map(sample => sample.enqueueAt)),
		cpuMs: (usage.user + usage.system) / 1000,
	};
}

/** Scheduler overhead: the same drain with no service time at all, scaled up so the CPU cost
 * clears the OS accounting granularity (Windows counts CPU in ~15.6ms ticks). */
const OVERHEAD_REQUESTS = REQUESTS * 10;

async function overheadRun(mode: "unlimited" | "fifo" | "priority"): Promise<number> {
	const model = createMockModel({
		provider: "bench",
		handler: async () => ({ content: [{ type: "text", text: "ok" }] }),
	});
	const dispatch = (tag: string, priority?: number): Promise<void> =>
		streamSimple(model, contextFor(tag), {
			...(mode === "unlimited" ? {} : { maxInFlightRequests: { bench: 1 } }),
			...(priority === undefined ? {} : { requestPriority: priority }),
		})
			.result()
			.then(() => {});
	const beforeCpu = process.cpuUsage();
	const inFlight: Array<Promise<void>> = [];
	for (let i = 0; i < OVERHEAD_REQUESTS; i++) {
		inFlight.push(dispatch(`req-${i}`, mode === "priority" ? (i % FOREGROUND_EVERY === 0 ? 1 : 0) : undefined));
	}
	await Promise.all(inFlight);
	const usage = process.cpuUsage(beforeCpu);
	return (usage.user + usage.system) / 1000;
}

function queueLatencyStats(samples: Sample[], foreground: boolean): { n: number; median: number; p90: number } {
	const waits = samples
		.filter(sample => sample.foreground === foreground)
		.map(sample => sample.grantAt - sample.enqueueAt);
	return { n: waits.length, median: median(waits), p90: p90(waits) };
}

/** Per-class latency statistics pooled across every measured run — no single-run selection. */
function pooledLatencyStats(
	runs: Awaited<ReturnType<typeof loadedLaneRun>>[],
	foreground: boolean,
): { n: number; median: number; p90: number } {
	return queueLatencyStats(
		runs.flatMap(run => run.samples),
		foreground,
	);
}

registerMockApi();
try {
	// Warm caches (module graph, mock registry) so measured runs are steady.
	await loadedLaneRun("fifo");
	await loadedLaneRun("priority");

	const modes = ["fifo", "priority"] as const;
	const collected: {
		fifo: Awaited<ReturnType<typeof loadedLaneRun>>[];
		priority: Awaited<ReturnType<typeof loadedLaneRun>>[];
	} = {
		fifo: [],
		priority: [],
	};
	for (const mode of modes) {
		for (let i = 0; i < MEASURE_RUNS; i++) {
			Bun.gc(true);
			collected[mode].push(await loadedLaneRun(mode));
		}
	}

	console.log(
		`provider-slot queueing bench: one saturated lane, limit 1, ${REQUESTS} requests, ` +
			`1 in ${FOREGROUND_EVERY} foreground, ${SERVICE_MS}ms service, ${MEASURE_RUNS} measured runs ` +
			`(latency samples pooled across all runs; queue order is deterministic)`,
	);
	console.log("mode                           fg-median  fg-p90   bg-median  bg-p90   total-ms  cpu-ms");
	for (const mode of modes) {
		// Latency statistics pool every run's samples; per-run scalars (total, cpu)
		// report their median across the runs.
		const fg = pooledLatencyStats(collected[mode], true);
		const bg = pooledLatencyStats(collected[mode], false);
		const pickMedian = (select: (run: Awaited<ReturnType<typeof loadedLaneRun>>) => number): number =>
			median(collected[mode].map(select));
		const label = mode === "fifo" ? "uniform-priority FIFO (baseline)" : "priority (fg=1, bg=0)";
		console.log(
			`${label.padEnd(30)} ${fmt(fg.median).padStart(9)} ${fmt(fg.p90).padStart(8)} ` +
				`${fmt(bg.median).padStart(10)} ${fmt(bg.p90).padStart(8)} ` +
				`${fmt(pickMedian(run => run.totalMs)).padStart(9)} ${fmt(pickMedian(run => run.cpuMs)).padStart(7)}` +
				`  (fg n=${fg.n}, bg n=${bg.n})`,
		);
	}

	console.log(
		`scheduler overhead: ${OVERHEAD_REQUESTS} zero-service dispatches, cpu-ms (median of ${MEASURE_RUNS} runs)`,
	);
	for (const mode of ["unlimited", "fifo", "priority"] as const) {
		const values: number[] = [];
		for (let i = 0; i < MEASURE_RUNS; i++) {
			Bun.gc(true);
			values.push(await overheadRun(mode));
		}
		console.log(`${mode.padEnd(9)} ${fmt(median(values)).padStart(7)}`);
	}
} finally {
	clearCustomApis();
}
