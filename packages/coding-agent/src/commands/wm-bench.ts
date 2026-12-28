import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { wmBenchHelp as commandHelp } from "../cli/command-help";
import { runWmBenchCommand } from "../wm-bench";
import { MAX_NAMES } from "../wm-bench/case";

/** Estimate models' reliable working-memory span on progressively longer shuffled name lists. */
export default class WmBench extends Command {
	static description = commandHelp.description;
	static args = {
		models: Args.string({
			description: "Model selectors with optional effort suffixes, e.g. opus:off sonnet:off",
			required: true,
			multiple: true,
		}),
	};

	static flags = {
		start: Flags.integer({ description: "Starting list size (default: 8)" }),
		max: Flags.integer({ description: `Largest list size (default and limit: ${MAX_NAMES})` }),
		refine: Flags.integer({ description: "Bisection steps between pass and failure, 0-10 (default: 2)" }),
		seed: Flags.integer({ description: "Fixture seed, an unsigned 32-bit integer (default: 1)" }),
		"max-tokens": Flags.integer({ description: "Max output tokens per request (default: 32768)" }),
		par: Flags.integer({ description: "Models benchmarked concurrently (default: 4)" }),
		json: Flags.boolean({ description: "Output JSON with fixtures, attempts, span estimates, and usage" }),
	};

	static examples = [
		"# Estimate direct working-memory span across models\n  omp wm-bench opus:off sonnet:off --seed 42",
		"# Resume above a previous pass without bisection\n  omp wm-bench opus --start 512 --refine 0 --seed 1",
		"# Replay a single list size as JSON\n  omp wm-bench opus --start 128 --max 128 --seed 42 --json",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(WmBench);
		await runWmBenchCommand({
			models: args.models ?? [],
			flags: {
				start: flags.start,
				max: flags.max,
				refine: flags.refine,
				seed: flags.seed,
				maxTokens: flags["max-tokens"],
				par: flags.par,
				json: flags.json,
			},
		});
	}
}
