/**
 * `omp mcp …` as a registered command, for `omp --help` and completions;
 * `cli.ts` dispatches it before the command framework (raw argv passthrough).
 */
import { Command } from "@oh-my-pi/pi-utils/cli";
import { mcpHelp } from "../cli/command-help";
import { runMcpCli } from "../mcp/cli-client";

export default class Mcp extends Command {
	static description = mcpHelp.description;
	static strict = false;
	static args = mcpHelp.args;

	async run(): Promise<void> {
		await runMcpCli(this.argv);
	}
}
