import { mutexListing } from "../coord/format";
import { coordLink } from "../coord/link";
import { motionListing, motionReport, noteBallotCaster, owedMotions } from "../coord/motions";
import type { MotionVote } from "../coord/protocol";
import { cfgMotionEnabled, cfgMutexEnabled } from "../coord/settings";
import { hiddenMotions, shownMotions } from "../coord/widget";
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

const MOTION_USAGE = "Usage: /motion [aye|hold|nay [#id] [reason] | force [#id] | withdraw [#id] | hide [#id] | show]";

/** Split a leading `#3` off `rest`; a bare number is part of the reason. */
function leadingMotionId(rest: string): { id?: string; rest: string } {
	const match = /^#(\d+)(?:\s+|$)/.exec(rest);
	return match ? { id: match[1], rest: rest.slice(match[0].length).trim() } : { rest };
}

/** Text of `/motion`: the listing, this session's answer given by its operator, or an open motion ended by one. */
async function motionCommand(args: string): Promise<string> {
	const link = coordLink();
	const state = await link.ready();
	const { verb, rest } = parseSubcommand(args);
	if (!verb) {
		const hidden = hiddenMotions.count(state.motions);
		const listing = motionListing(state, link.pid);
		if (hidden === 0) return listing;
		return `${listing}\n${hidden} hidden from this session's widget; \`/motion show\` brings ${hidden === 1 ? "it" : "them"} back.`;
	}
	const { id: named, rest: reason } = leadingMotionId(rest);
	// Only an answer carries text after the id.
	if (reason && (verb === "hide" || verb === "force" || verb === "withdraw")) return MOTION_USAGE;
	if (verb === "hide") {
		const shown = hiddenMotions.visible(shownMotions(state));
		const targets = named ? shown.filter(motion => motion.id === named) : shown;
		if (targets.length === 0) return named ? `No motion #${named} is shown.` : "No motion is shown.";
		const ids = hiddenMotions.hide(targets).map(id => `#${id}`);
		const them = ids.length === 1 ? "it" : "them";
		return `Hid ${ids.join(", ")} from this session's widget until ${them} settle${ids.length === 1 ? "s" : ""}. \`/motion show\` brings ${them} back.`;
	}
	if (verb === "show") {
		const count = hiddenMotions.showAll();
		return count === 0 ? "No motion is hidden." : `Showing ${count} hidden motion${count === 1 ? "" : "s"} again.`;
	}
	const open = state.motions.filter(motion => motion.outcome === undefined);
	if (verb === "aye" || verb === "hold" || verb === "nay") {
		const asked = open.filter(motion => motion.voters.includes(link.pid));
		const owed = owedMotions(state, link.pid);
		const id = named ?? (owed.length === 1 ? owed[0]!.id : asked.length === 1 ? asked[0]!.id : undefined);
		if (!id) return asked.length === 0 ? "No open motion asks this session." : `Name the motion. ${MOTION_USAGE}`;
		const vote: MotionVote = verb;
		const motion = await link.vote(id, vote, reason || (vote === "aye" ? undefined : "the operator's answer"));
		noteBallotCaster(motion, "operator");
		return `Recorded \`${vote}\` for this session.\n${motionReport(link.state, motion, link.pid)}`;
	}
	if (verb === "force" || verb === "withdraw") {
		const candidates = verb === "withdraw" ? open.filter(motion => motion.pid === link.pid) : open;
		const id = named ?? (candidates.length === 1 ? candidates[0]!.id : undefined);
		if (!id) return candidates.length === 0 ? "No open motion to end." : `Name the motion. ${MOTION_USAGE}`;
		return motionReport(link.state, await link.conclude(id, verb), link.pid);
	}
	return MOTION_USAGE;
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
	{
		name: "motion",
		description: "List the motions put to omp sessions, answer or end one, or hide them from this session's widget",
		acpInputHint: "[aye|hold|nay [#id] [reason] | force [#id] | withdraw [#id] | hide [#id] | show]",
		subcommands: subcommands({
			aye: ["Answer for this session: nothing is in the way", "[#id]"],
			hold: ["Answer for this session: not yet", "[#id] [reason]"],
			nay: ["Answer for this session: it must not happen now", "[#id] [reason]"],
			force: ["Carry an open motion whatever the answers", "[#id]"],
			withdraw: ["Take this session's motion back", "[#id]"],
			hide: ["Take motions off this session's widget until they settle", "[#id]"],
			show: "Show the motions hidden with /motion hide",
		}),
		subcommandOptional: true,
		allowArgs: true,
		handle: async (command, runtime) => {
			if (!cfgMotionEnabled.get(runtime.settings)) {
				await runtime.output("Motions are off: set motion.enabled.");
				return;
			}
			try {
				await runtime.output(await motionCommand(command.args));
			} catch (error) {
				await runtime.output(error instanceof Error ? error.message : String(error));
			}
		},
	},
];
