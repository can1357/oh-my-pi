import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { mvHelp } from "../cli/command-help";
import { projectMemoryMover } from "../hindsight/project-move";
import { moveProject } from "../session/project-move";

/** Move a directory and relocate its saved OMP history and Hindsight project tags. */
export default class Move extends Command {
	static description = mvHelp.description;

	static args = {
		source: Args.string({ description: "Directory to move (close its OMP sessions first)", required: true }),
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
		"keep-memory-tags": Flags.boolean({
			description: "Leave Hindsight memories under the old project tag",
		}),
	};

	static examples = ["omp mv ~/src/old-name ~/src/new-name", "omp mv --virtual ~/src/old-name ~/src/new-name"];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Move);
		const { source, destination } = args;
		if (source === undefined || destination === undefined) {
			throw new CliUsageError("Usage: omp mv <source> <destination>");
		}
		const memory = flags["keep-memory-tags"] ? undefined : projectMemoryMover(source);
		const moved = await moveProject(source, destination, { virtual: flags.virtual, beforeMove: memory?.beforeMove });
		process.stdout.write(`${moved}\n`);
		if (!memory) return;
		// The folder has moved; a memory failure is reported, never an error exit.
		try {
			for (const line of await memory.afterMove(moved)) process.stderr.write(`${line}\n`);
		} catch (error) {
			process.stderr.write(
				`Hindsight memories were not retagged: ${error instanceof Error ? error.message : String(error)}\n`,
			);
		}
	}
}
