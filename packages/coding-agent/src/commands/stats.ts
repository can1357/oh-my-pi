/**
 * View usage statistics or report composer prediction acceptance.
 */

import { formatPercent } from "@oh-my-pi/pi-utils";
import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { statsHelp as commandHelp } from "../cli/command-help";
import type { StatsCommandArgs } from "../cli/stats-cli";
import * as statsCli from "../cli/stats-cli";
import { readPredictionCounts } from "../session/session-index";
import { initTheme } from "../ui/theme/service";

export default class Stats extends Command {
	static description = commandHelp.description;
	static flags = {
		port: Flags.integer({ char: "p", description: "Port for the dashboard server", default: 3847 }),
		host: Flags.string({ description: "Host to bind", default: "127.0.0.1" }),
		json: Flags.boolean({ char: "j", description: "Output stats as JSON", default: false }),
		summary: Flags.boolean({ char: "s", description: "Print summary to console", default: false }),
		predictions: Flags.boolean({ description: "Report composer prediction insertions by turn and alternative" }),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(Stats);
		if (flags.predictions) {
			const { offeredTurns, acceptedTurns, offered, accepted } = readPredictionCounts();
			const turnAcceptanceRate = offeredTurns === 0 ? null : acceptedTurns / offeredTurns;
			const acceptanceRate = offered === 0 ? null : accepted / offered;
			if (flags.json) {
				console.log(
					JSON.stringify({ offeredTurns, acceptedTurns, turnAcceptanceRate, offered, accepted, acceptanceRate }),
				);
			} else if (turnAcceptanceRate === null || acceptanceRate === null) {
				console.log("No composer predictions recorded.");
			} else {
				console.log(
					`Composer prediction use: ${formatPercent(turnAcceptanceRate)} (${acceptedTurns} of ${offeredTurns} turns with logged offers)`,
				);
				console.log(
					`Alternatives inserted: ${formatPercent(acceptanceRate)} (${accepted} of ${offered} offered alternatives)`,
				);
			}
			return;
		}

		const cmd: StatsCommandArgs = {
			port: flags.port,
			host: flags.host ?? "127.0.0.1",
			json: flags.json,
			summary: flags.summary,
		};

		initTheme();
		await statsCli.runStatsCommand(cmd);
	}
}
