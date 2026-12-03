/**
 * `omp wm-bench` — working-memory and selective-retrieval span benchmark.
 *
 * Measures the largest shuffled list of numbered Korean (Hangul) and Chinese
 * (Hanzi) names a model can filter and numerically sort without error, doubling
 * to bracket the cliff and bisecting to narrow the estimate.
 */
import { streamSimple } from "@oh-my-pi/pi-ai";
import chalk from "@oh-my-pi/pi-utils/chalk";
import {
	type BenchOutputDeps,
	type BenchRuntime,
	createBenchBoardOutputs,
	createDefaultBenchRuntime,
	normalizePositiveInteger,
	resolveBenchTargets,
	type StreamSimpleFn,
} from "../cli/bench-runtime";
import { createWmBenchBoard, formatWmBenchScoreboard } from "./board";
import { MAX_NAMES } from "./case";
import { runWmBench, type WmBenchSummary } from "./runner";

const DEFAULT_START = 8;
const DEFAULT_REFINE = 2;
const DEFAULT_SEED = 1;
const DEFAULT_MAX_TOKENS = 32_768;
const DEFAULT_PAR = 4;

/** Selectors and workload bounds for a wm-bench invocation. */
export interface WmBenchCommandArgs {
	models: string[];
	flags: {
		start?: number;
		max?: number;
		refine?: number;
		seed?: number;
		maxTokens?: number;
		par?: number;
		json?: boolean;
	};
}

/** Benchmark runtime and stream overrides for local runs and tests. */
export interface WmBenchDependencies extends BenchOutputDeps {
	createRuntime?: () => Promise<BenchRuntime>;
	streamSimple?: StreamSimpleFn;
	now?: () => number;
	randomSessionId?: () => string;
	stdoutIsTTY?: boolean;
}

/** Resolve selectors, run every model with live progress, and render the ranked scoreboard. */
export async function runWmBenchCommand(
	command: WmBenchCommandArgs,
	deps: WmBenchDependencies = {},
): Promise<WmBenchSummary> {
	if (command.models.length === 0) {
		throw new Error("Pass at least one model selector, e.g. `omp wm-bench opus:off sonnet:off`");
	}
	const { flags } = command;
	const start = normalizePositiveInteger("start", flags.start, DEFAULT_START);
	const max = normalizePositiveInteger("max", flags.max, MAX_NAMES);
	if (start < 2 || start > max || max > MAX_NAMES) {
		throw new Error(`Expected 2 <= --start <= --max <= ${MAX_NAMES}, got ${start} and ${max}`);
	}
	const refine = flags.refine ?? DEFAULT_REFINE;
	if (!Number.isInteger(refine) || refine < 0 || refine > 10) {
		throw new Error(`Expected --refine to be an integer from 0 to 10, got ${refine}`);
	}
	const seed = flags.seed ?? DEFAULT_SEED;
	if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) {
		throw new Error(`Expected --seed to be an unsigned 32-bit integer, got ${seed}`);
	}
	const maxTokens = normalizePositiveInteger("max-tokens", flags.maxTokens, DEFAULT_MAX_TOKENS);
	const par = normalizePositiveInteger("par", flags.par, DEFAULT_PAR);
	const json = flags.json === true;

	const { stdout, stderr, writeStdout, writeStderr, setExitCode } = createBenchBoardOutputs(deps, json);
	const board = json ? undefined : createWmBenchBoard({ seed, start, max, refine }, stdout, stderr);

	const runtime = await (deps.createRuntime ?? createDefaultBenchRuntime)();
	try {
		const targets = await resolveBenchTargets(command.models, runtime.modelRegistry, runtime.settings, writeStderr);
		const refineNote = refine > 0 && start < max ? ` · ${refine} bisect step${refine === 1 ? "" : "s"}` : "";
		board?.log(
			chalk.dim(
				`wm-bench · ${targets.length} model${targets.length === 1 ? "" : "s"} · seed ${seed} · ${start}..${max} names${refineNote} · temperature 0`,
			),
		);
		const summary = await runWmBench({
			targets,
			runtime,
			seed,
			start,
			max,
			refine,
			maxTokens,
			par,
			stream: deps.streamSimple ?? streamSimple,
			now: deps.now ?? (() => performance.now()),
			randomSessionId: deps.randomSessionId ?? (() => Bun.randomUUIDv7()),
			observer: board,
		});
		board?.close();
		if (json) writeStdout(`${JSON.stringify(summary, null, 2)}\n`);
		else if (summary.models.length > 0) {
			writeStdout(`\n${formatWmBenchScoreboard(summary, stdout.isTTY ? stdout.columns : undefined)}`);
		}
		if (summary.models.every(report => report.largestPass === null)) setExitCode(1);
		return summary;
	} finally {
		board?.close();
		runtime.close?.();
	}
}
