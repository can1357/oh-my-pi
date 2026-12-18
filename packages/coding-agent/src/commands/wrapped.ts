/**
 * Replay a year in omp, Wrapped-style: the fullscreen card presentation with its soundtrack.
 */
import { getProjectDir } from "@oh-my-pi/pi-utils";
import { Args, CliUsageError, Command } from "@oh-my-pi/pi-utils/cli";
import { wrappedHelp as commandHelp } from "../cli/command-help";
import { runWrappedCommand } from "../cli/wrapped-cli";
import { Settings, settings } from "../config/settings";
import { themePreferences } from "../modes/settings";
import { initTheme } from "../ui/theme/service";
import { parseWrappedYear } from "../wrapped/offer";

export default class Wrapped extends Command {
	static description = commandHelp.description;

	static args = {
		year: Args.string({
			description: "Year to replay (default: the season's year from Dec 1 to Jan 15, else this year)",
			required: false,
		}),
	};

	static examples = ["omp wrapped", "omp wrapped 2026"];

	async run(): Promise<void> {
		const { args } = await this.parse(Wrapped);
		const year = args.year === undefined ? undefined : parseWrappedYear(args.year);
		if (args.year !== undefined && year === undefined) {
			throw new CliUsageError(`Expected a four-digit year, got "${args.year}"`);
		}
		if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
			console.error("omp wrapped is interactive and requires a TTY");
			process.exit(1);
		}
		await Settings.init({ cwd: getProjectDir() });
		initTheme(themePreferences(settings));
		await runWrappedCommand(year);
	}
}
