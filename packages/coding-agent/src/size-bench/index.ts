/**
 * `omp size-bench` — black-box parameter-count and parametric memory profiler.
 *
 * Uses incompressible Wikidata founding years (6 sitelink tiers) and Project
 * Gutenberg verbatim next-word memorization (16 classics), calibrated via
 * log-linear regression on 30 open-weight models (3B–1,000B, LOO R²=0.87).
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
import { createSizeBenchBoard, formatSizeBenchScoreboard, type SizeBenchBoard } from "./board";
import { runSizeBench, type SizeBenchSummary } from "./runner";
import { SIZE_BENCH_CALIBRATION, SIZE_BENCH_PROBES } from "./score";

const DEFAULT_PROBES_PER_FAMILY = SIZE_BENCH_PROBES.facts.length;
const MIN_PROBES_PER_FAMILY = 6;
const DEFAULT_PROBE_PAR = 12;

/** Selectors and probe counts for a size-bench invocation. */
export interface SizeBenchCommandArgs {
	models: string[];
	flags: {
		probes?: number;
		par?: number;
		probePar?: number;
		json?: boolean;
	};
}

/** Benchmark runtime and stream overrides for local runs and tests. */
export interface SizeBenchDependencies extends BenchOutputDeps {
	createRuntime?: () => Promise<BenchRuntime>;
	streamSimple?: StreamSimpleFn;
	now?: () => number;
	randomSessionId?: () => string;
	stdoutIsTTY?: boolean;
}

/** Resolve selectors, run all probes with a live board, and print the ranked scoreboard. */
export async function runSizeBenchCommand(
	command: SizeBenchCommandArgs,
	deps: SizeBenchDependencies = {},
): Promise<SizeBenchSummary> {
	if (command.models.length === 0) {
		throw new Error("Pass at least one model selector, e.g. `omp size-bench opus sonnet`");
	}
	const { flags } = command;
	const probesPerFamily = normalizePositiveInteger("probes", flags.probes, DEFAULT_PROBES_PER_FAMILY);
	if (probesPerFamily < MIN_PROBES_PER_FAMILY || probesPerFamily > DEFAULT_PROBES_PER_FAMILY) {
		throw new Error(
			`Expected ${MIN_PROBES_PER_FAMILY} <= --probes <= ${DEFAULT_PROBES_PER_FAMILY}, got ${probesPerFamily}`,
		);
	}
	// Targets are separate endpoints and `--probe-par` already bounds each one, so all run at once unless capped.
	const par = normalizePositiveInteger("par", flags.par, Number.POSITIVE_INFINITY);
	const probePar = normalizePositiveInteger("probe-par", flags.probePar, DEFAULT_PROBE_PAR);
	const json = flags.json === true;

	const { stdout, writeStdout, writeStderr, setExitCode } = createBenchBoardOutputs(deps, json);
	const runtime = await (deps.createRuntime ?? createDefaultBenchRuntime)();
	let board: SizeBenchBoard | undefined;
	try {
		const targets = await resolveBenchTargets(command.models, runtime.modelRegistry, runtime.settings, writeStderr);
		board = json ? undefined : createSizeBenchBoard({ probesPerFamily, totalModels: targets.length }, stdout);
		const cal = SIZE_BENCH_CALIBRATION.combined;
		board?.log(
			chalk.dim(
				`size-bench · ${targets.length} model${targets.length === 1 ? "" : "s"} · ${probesPerFamily} fact + ${probesPerFamily} verbatim probes · calibrated on ${cal.sampleCount} open models (LOO R²=${cal.looR2.toFixed(2)}, ${cal.medFold}× med err)`,
			),
		);
		const summary = await runSizeBench({
			targets,
			runtime,
			probesPerFamily,
			par,
			probePar,
			stream: deps.streamSimple ?? streamSimple,
			now: deps.now ?? (() => performance.now()),
			randomSessionId: deps.randomSessionId ?? (() => Bun.randomUUIDv7()),
			observer: board,
		});
		board?.close();
		if (json) writeStdout(`${JSON.stringify(summary, null, 2)}\n`);
		else if (summary.models.length > 0) {
			writeStdout(`\n${formatSizeBenchScoreboard(summary, stdout.isTTY ? stdout.columns : undefined)}`);
		}
		if (summary.models.every(report => report.estimate.totalB === null)) setExitCode(1);
		return summary;
	} finally {
		board?.close();
		runtime.close?.();
	}
}
