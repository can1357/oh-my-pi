/** Motions as the agents and operators of one instance see them: who owes an answer, the count, the wording. */
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { parseToolArgs } from "../exec/tool-cli";
import commandUnreadableTemplate from "../prompts/system/coord-command-unreadable.md" with { type: "text" };
import motionReportTemplate from "../prompts/system/motion-report.md" with { type: "text" };
import motionUnansweredTemplate from "../prompts/system/motion-unanswered.md" with { type: "text" };
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { escapeHarnessTags } from "../session/harness-tags";
import { extractFlatShellCommandSegments, tokenizeShellSegments } from "../tools/shell-tokenize";
import type { Tool } from "../tools";
import { toolCommandCallName } from "../tools/tool-commands";
import { instanceLabel } from "./format";
import type { CoordBallot, CoordMotion, CoordState } from "./protocol";

/** Name of the tool a main agent answers motions with. */
export const MOTION_TOOL = "motion";

/** The answers to a motion, by kind, and the instances that have not answered. */
export interface MotionTally {
	aye: CoordBallot[];
	hold: CoordBallot[];
	nay: CoordBallot[];
	waiting: number[];
}

/** Count the latest answer of each instance still asked. */
export function motionTally(motion: CoordMotion): MotionTally {
	const tally: MotionTally = { aye: [], hold: [], nay: [], waiting: [] };
	for (const voter of motion.voters) {
		const ballot = motion.ballots.find(candidate => candidate.pid === voter);
		if (ballot) tally[ballot.vote].push(ballot);
		else tally.waiting.push(voter);
	}
	return tally;
}

/** The open motions instance `pid` is asked and has not answered. */
export function owedMotions(state: CoordState | undefined, pid: number): CoordMotion[] {
	if (!state) return [];
	return state.motions.filter(
		motion =>
			motion.outcome === undefined &&
			motion.voters.includes(pid) &&
			!motion.ballots.some(ballot => ballot.pid === pid),
	);
}

/** Who moved `motion`, as instance `selfPid` addresses it. */
export function moverLabel(state: CoordState | undefined, motion: CoordMotion, selfPid: number): string {
	const instance = instanceLabel(state, motion.pid, selfPid);
	return motion.agent === MAIN_AGENT_ID ? instance : `agent \`${motion.agent}\` of ${instance}`;
}

/** Whether the action a settled motion announced goes ahead. */
export function motionProceeds(motion: CoordMotion): boolean {
	return motion.outcome === "carried" || motion.outcome === "forced";
}

/**
 * Who cast this session's latest ballot on a motion, by {@link motionKey}. The room does not record it, and both
 * paths that cast a ballot (the `motion` tool and `/motion`) run in this process. A motion with no entry was
 * answered by nobody here, or by the agent.
 */
const ballotCasters = new Map<string, "agent" | "operator">();

/** Record who cast this session's latest ballot on `motion`. */
export function noteBallotCaster(motion: CoordMotion, caster: "agent" | "operator"): void {
	ballotCasters.set(motionKey(motion), caster);
}

/** Whether this session's operator cast its latest ballot on `motion`. */
export function castByOperator(motion: CoordMotion): boolean {
	return ballotCasters.get(motionKey(motion)) === "operator";
}

/** Identifies a motion across a restarted room, which numbers its motions from 1 again: the id and the time it was moved. */
export function motionKey(motion: CoordMotion): string {
	return `${motion.id}@${motion.since}`;
}

/**
 * A motion with every answer, for a model: one headline, then one line per
 * `hold` and `nay` with its reason and one naming who has not answered.
 */
export function motionReport(state: CoordState | undefined, motion: CoordMotion, selfPid: number): string {
	const tally = motionTally(motion);
	const who = (pid: number): string => instanceLabel(state, pid, selfPid);
	return prompt
		.render(motionReportTemplate, {
			id: motion.id,
			mover: moverLabel(state, motion, selfPid),
			outcome: motion.outcome,
			by: motion.by === undefined ? undefined : who(motion.by),
			text: escapeHarnessTags(motion.text),
			mutex: motion.mutex,
			asked: motion.voters.length,
			aye: tally.aye.length,
			hold: tally.hold.length,
			nay: tally.nay.length,
			waiting: tally.waiting.length,
			ballots: [...tally.nay, ...tally.hold].map(ballot => ({
				vote: ballot.vote,
				who: who(ballot.pid),
				reason: ballot.reason ? escapeHarnessTags(ballot.reason) : undefined,
			})),
			waitingWho: tally.waiting.map(who).join(", "),
		})
		.trimEnd();
}

/** Every motion the room holds, open ones first. */
export function motionListing(state: CoordState, selfPid: number): string {
	if (state.motions.length === 0) return "No motion is open.";
	const open = state.motions.filter(motion => motion.outcome === undefined);
	const settled = state.motions.filter(motion => motion.outcome !== undefined);
	return [...open, ...settled].map(motion => motionReport(state, motion, selfPid)).join("\n");
}

/** The command a voter answers motion `id` with; its presence in a context shows the model was asked. */
function motionVoteCommand(id: string): string {
	return `motion vote --id ${id} `;
}

/** Reads the arguments of a `motion` command line the way the tool command does. */
export type MotionArgvParser = (argv: string[]) => Promise<Record<string, unknown>>;

/** A {@link MotionArgvParser} for `tool`, from its own schema; never reads a file or stdin. */
export function motionArgvParser(tool: Tool): MotionArgvParser {
	const schema = toolWireSchema(tool);
	return argv =>
		parseToolArgs(schema, argv, {
			cwd: "",
			stdin: "",
			readSource: async () => {
				throw new Error("argument sources are not read here");
			},
		});
}

/**
 * What a call passes to the `motion` tool: its arguments; `"unreadable"` when
 * it leads with the `motion` command but the line cannot be split into one
 * command; undefined when it is no `motion` call, or a line of several
 * commands or arguments the tool would not accept.
 */
async function motionCallArguments(
	toolName: string,
	args: unknown,
	parseArgv: MotionArgvParser,
): Promise<Record<string, unknown> | "unreadable" | undefined> {
	if (toolName === MOTION_TOOL) return isRecord(args) ? args : undefined;
	if (!isRecord(args) || typeof args.command !== "string") return undefined;
	if (toolCommandCallName({ name: toolName, arguments: { command: args.command } }) !== MOTION_TOOL) return undefined;
	const segments = extractFlatShellCommandSegments(args.command);
	if (segments.length === 0) return "unreadable";
	if (segments.length !== 1) return undefined;
	const words = tokenizeShellSegments(segments[0]!.text)[0];
	if (words?.[0] !== MOTION_TOOL) return undefined;
	try {
		return await parseArgv(words.slice(1));
	} catch {
		return undefined;
	}
}

/** Whether `args` answer one of the `owed` motions: a vote value, its reason when it needs one, and an owed id. */
function answersOwed(args: Record<string, unknown>, owed: readonly CoordMotion[]): boolean {
	if (args.op !== "vote") return false;
	if (args.vote !== "aye" && args.vote !== "hold" && args.vote !== "nay") return false;
	if (args.vote !== "aye" && (typeof args.reason !== "string" || args.reason.trim() === "")) return false;
	if (args.id === undefined) return owed.length === 1;
	return owed.some(motion => motion.id === args.id);
}

/**
 * The `mutex` or `motion` command a bash call leads with when the line cannot
 * be split into commands (a backtick, `$(`, a heredoc, grouping); undefined
 * otherwise.
 */
export function unreadableCoordCommand(toolName: string, args: unknown): string | undefined {
	if (!isRecord(args) || typeof args.command !== "string") return undefined;
	const name = toolCommandCallName({ name: toolName, arguments: { command: args.command } });
	if (name !== MOTION_TOOL && name !== "mutex") return undefined;
	return extractFlatShellCommandSegments(args.command).length === 0 ? name : undefined;
}

/** Why a coordination command line was not taken apart, and how to write it so it is. */
export function commandUnreadableNotice(command: string): string {
	return prompt.render(commandUnreadableTemplate, { command }).trim();
}

/** Messages searched, newest first, for the notice of an owed motion. */
const NOTICE_SEARCH_DEPTH = 400;

export interface MotionGateCall {
	state: CoordState | undefined;
	pid: number;
	toolName: string;
	args: unknown;
	/** Every tool call of the assistant message this call came in. */
	calls: readonly { name: string; args: unknown }[];
	/** The context the assistant message was produced from. */
	messages: readonly { role: string; content?: unknown }[];
	parseArgv: MotionArgvParser;
}

/**
 * Why the main agent may not run a call yet: it was shown a motion, has not
 * answered it, and this message casts no vote. A vote is a `motion vote` that
 * answers a motion owed and stands alone in its command. A motion that reached
 * the room after the model produced the message is not held against it.
 */
export async function motionAnswerRefusal(call: MotionGateCall): Promise<string | undefined> {
	const owed = owedMotions(call.state, call.pid);
	if (owed.length === 0) return undefined;
	const read = await Promise.all(
		[{ name: call.toolName, args: call.args }, ...call.calls].map(other =>
			motionCallArguments(other.name, other.args, call.parseArgv),
		),
	);
	if (read.some(args => typeof args === "object" && answersOwed(args, owed))) return undefined;
	const from = Math.max(0, call.messages.length - NOTICE_SEARCH_DEPTH);
	for (const motion of owed) {
		const asked = motionVoteCommand(motion.id);
		for (let index = call.messages.length - 1; index >= from; index--) {
			const message = call.messages[index]!;
			if (message.role !== "custom" || typeof message.content !== "string" || !message.content.includes(asked))
				continue;
			const refusal = prompt
				.render(motionUnansweredTemplate, {
					id: motion.id,
					mover: moverLabel(call.state, motion, call.pid),
					text: escapeHarnessTags(motion.text),
				})
				.trim();
			return read[0] === "unreadable" ? `${refusal}\n\n${commandUnreadableNotice(MOTION_TOOL)}` : refusal;
		}
	}
	return undefined;
}
