import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { mvHelp } from "../cli/command-help";
import { moveProject } from "../session/project-move";

/** Move a directory and relocate its saved OMP history. */
export default class Move extends Command {
	static description = mvHelp.description;

	static args = {
		source: Args.string({ description: "Directory to move; the daemon pauses its session writers", required: true }),
		destination: Args.string({
			description:
				"New path (must not exist); on another filesystem the folder is copied, then the original deleted",
			required: true,
		}),
	};

	static flags = {
		virtual: Flags.boolean({
			description: "You already moved the directory: relocate OMP history to DESTINATION and touch nothing",
		}),
	};

	static examples = ["omp mv ~/src/old-name ~/src/new-name", "omp mv --virtual ~/src/old-name ~/src/new-name"];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Move);
		const { source, destination } = args;
		if (source === undefined || destination === undefined) {
			throw new CliUsageError("Usage: omp mv <source> <destination>");
		}
		const moved = await moveProject(source, destination, { virtual: flags.virtual ?? false });
		process.stdout.write(`${moved}\n`);
	}
}
