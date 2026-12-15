/**
 * Launch the interactive TUI as a dedicated Collab guest.
 */

import { APP_NAME } from "@oh-my-pi/pi-utils";
import { Args, Command } from "@oh-my-pi/pi-utils/cli";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import { parseArgs } from "../cli/args";
import { joinHelp as commandHelp } from "../cli/command-help";
import { CollabJoinError } from "../collab/guest";
import { sanitizeDisplayLine } from "../extensibility/inventory/display-text";
import { runRootCommand } from "../main";

export default class Join extends Command {
	static description = commandHelp.description;
	static flags = commandHelp.flags;
	static args = {
		link: Args.string({
			description: "Collab link shared by the host (/collab)",
			required: true,
		}),
	};

	static examples = [`${APP_NAME} join "relay.example.sh/abc123#key"`];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Join);
		const link = args.link?.trim();
		if (!link) {
			process.stderr.write(`Usage: ${APP_NAME} join <link>\n`);
			process.exitCode = 1;
			return;
		}
		if (!process.stdin.isTTY || !process.stdout.isTTY) {
			process.stderr.write(`${APP_NAME} join requires an interactive terminal\n`);
			process.exitCode = 1;
			return;
		}
		const parsed = parseArgs([]);
		parsed.join = { link, noLocalFallback: flags["no-local-fallback"] };
		try {
			await runRootCommand(parsed, []);
		} catch (error) {
			if (!(error instanceof CollabJoinError)) throw error;
			process.stderr.write(`${sanitizeDisplayLine(error.message)}\n`);
			await postmortem.quit(1);
		}
	}
}
