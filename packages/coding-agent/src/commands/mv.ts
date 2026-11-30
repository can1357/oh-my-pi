import { Args, CliUsageError, Command } from "@oh-my-pi/pi-utils/cli";
import { mvHelp } from "../cli/command-help";
import { moveProject } from "../session/project-move";

/** Move a directory and relocate its saved OMP history. */
export default class Move extends Command {
	static description = mvHelp.description;

	static args = {
		source: Args.string({ description: "Directory to move (close its OMP sessions first)", required: true }),
		destination: Args.string({ description: "New path on the same filesystem (must not exist)", required: true }),
	};

	static examples = ["omp mv ~/src/old-name ~/src/new-name"];

	async run(): Promise<void> {
		const { args } = await this.parse(Move);
		const { source, destination } = args;
		if (source === undefined || destination === undefined) {
			throw new CliUsageError("Usage: omp mv <source> <destination>");
		}
		const moved = await moveProject(source, destination);
		process.stdout.write(`${moved}\n`);
	}
}
