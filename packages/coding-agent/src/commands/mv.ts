import * as fs from "node:fs";
import * as path from "node:path";
import { getSessionsDir, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { mvHelp } from "../cli/command-help";
import { projectMemoryMover } from "../hindsight/project-move";
import { moveProject } from "../session/project-move";

/** Move a directory and relocate its saved OMP history (and, on request, its Hindsight project tag). */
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
		memories: Flags.boolean({
			description: "Also move the folder's Hindsight memories to its new project tag",
		}),
	};

	static examples = [
		"omp mv ~/src/old-name ~/src/new-name",
		"omp mv --virtual ~/src/old-name ~/src/new-name",
		"omp mv --memories ~/src/old-name ~/src/new-name",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Move);
		const { source, destination } = args;
		if (source === undefined || destination === undefined) {
			throw new CliUsageError("Usage: omp mv <source> <destination>");
		}
		if (flags.virtual && flags.memories) throw new CliUsageError("--memories cannot be used with --virtual");
		// Held across the move and the retag, apart from the session move lock, so session starts
		// never wait on the server, and no move scans or moves a folder while a retag runs.
		const sessions = getSessionsDir();
		fs.mkdirSync(sessions, { recursive: true });
		const lock = tryAcquireFileLock(path.join(sessions, ".project-move-memories"));
		if (!lock) throw new CliUsageError("Another `omp mv --memories` is in progress; retry shortly");
		try {
			const memory = flags.memories ? await projectMemoryMover(source) : undefined;
			if (typeof memory === "string") throw new CliUsageError(`--memories: ${memory}`);
			const moved = await moveProject(source, destination, {
				virtual: flags.virtual,
				beforeMove: memory?.beforeMove,
			});
			process.stdout.write(`${moved}\n`);
			for (const line of (await memory?.afterMove(moved)) ?? []) process.stderr.write(`${line}\n`);
		} finally {
			lock.release();
		}
	}
}
