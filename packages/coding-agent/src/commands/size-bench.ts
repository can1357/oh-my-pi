import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { sizeBenchHelp as commandHelp } from "../cli/command-help";
import { runSizeBenchCommand } from "../size-bench";
import { SIZE_BENCH_PROBES } from "../size-bench/score";

/** Estimate model parameter count and parametric memory properties via incompressible probes. */
export default class SizeBench extends Command {
	static description = commandHelp.description;
	static args = {
		models: Args.string({
			description: "Model selectors (provider/model or fuzzy id, e.g. opus sonnet gpt-6.1-terra)",
			required: true,
			multiple: true,
		}),
	};

	static flags = {
		probes: Flags.integer({
			description: `Probes per family (factual + verbatim), 6-${SIZE_BENCH_PROBES.facts.length} (default: ${SIZE_BENCH_PROBES.facts.length})`,
		}),
		par: Flags.integer({ description: "Models benchmarked concurrently (default: all)" }),
		"probe-par": Flags.integer({ description: "Concurrent probe requests per model (default: 12)" }),
		json: Flags.boolean({ description: "Output JSON with full calibration, tier curve, and estimates" }),
	};

	static examples = [
		"# Estimate total parameter size and knowledge profile\n  omp size-bench opus sonnet haiku",
		"# Faster 96-probe stratified run (48 factual + 48 verbatim)\n  omp size-bench gpt-6.1-terra --probes 48",
		"# JSON output for scripting or plotting\n  omp size-bench opus --json",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(SizeBench);
		await runSizeBenchCommand({
			models: args.models ?? [],
			flags: {
				probes: flags.probes,
				par: flags.par,
				probePar: flags["probe-par"],
				json: flags.json,
			},
		});
	}
}
