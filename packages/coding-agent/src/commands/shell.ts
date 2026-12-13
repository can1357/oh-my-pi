/**
 * Interactive shell console.
 */

import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { shellHelp as commandHelp } from "../cli/command-help";
import { runShellCommand, type ShellCommandArgs } from "../cli/shell-cli";
import type { ShellDefaultBackend } from "../exec/settings";
import { initTheme } from "../ui/theme/service";

export default class Shell extends Command {
	static description = commandHelp.description;
	static flags = {
		cwd: Flags.string({ char: "C", description: "Set working directory for commands" }),
		timeout: Flags.integer({ char: "t", description: "Bash backend: timeout per command in milliseconds" }),
		"no-snapshot": Flags.boolean({ description: "Bash backend: skip sourcing snapshot from user shell" }),
		backend: Flags.string({
			description: "Shell backend (auto|powershell|bash|configured)",
			options: ["auto", "powershell", "bash", "configured"],
		}),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(Shell);

		const cmd: ShellCommandArgs = {
			cwd: flags.cwd,
			timeoutMs: flags.timeout,
			noSnapshot: flags["no-snapshot"],
			backend: flags.backend as ShellDefaultBackend | undefined,
		};

		initTheme();
		await runShellCommand(cmd);
	}
}
