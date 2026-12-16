import { mutexListing } from "../coord/format";
import { coordLink } from "../coord/link";
import { cfgMutexEnabled } from "../coord/settings";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { parseSubcommand } from "./helpers/parse";
import { subcommands } from "./helpers/spec-handlers";
import type { SlashCommandSpec } from "./types";

const MUTEX_USAGE = "Usage: /mutex [release <name>]";

/** Text of `/mutex`: the listing, or the outcome of taking a mutex from its holder. */
async function mutexCommand(args: string): Promise<string> {
	const link = coordLink();
	const self = { pid: link.pid, agent: MAIN_AGENT_ID };
	const { verb, rest } = parseSubcommand(args);
	if (!verb) return mutexListing(await link.ready(), self);
	if (verb !== "release" || !rest) return MUTEX_USAGE;
	const evicted = await link.evict(rest);
	if (!evicted) return `Mutex \`${rest}\` is not held.`;
	const next = link.mutex(rest)?.holder;
	return `Took \`${rest}\` from its holder (told).${next ? " The next in line holds it now." : " It is free."}`;
}

export const BUILTIN_COORD_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "mutex",
		description: "List the mutexes agents hold across omp sessions, or take one from its holder",
		acpInputHint: "[release <name>]",
		subcommands: subcommands({ release: ["Take a mutex from whoever holds it", "<name>"] }),
		subcommandOptional: true,
		allowArgs: true,
		handle: async (command, runtime) => {
			if (!cfgMutexEnabled.get(runtime.settings)) {
				await runtime.output("Mutexes are off: set mutex.enabled.");
				return;
			}
			try {
				await runtime.output(await mutexCommand(command.args));
			} catch (error) {
				await runtime.output(error instanceof Error ? error.message : String(error));
			}
		},
	},
];
