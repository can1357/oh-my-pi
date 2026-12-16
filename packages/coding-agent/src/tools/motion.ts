import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import { CoordUnavailableError, coordLink } from "../coord/link";
import { motionListing, motionProceeds, motionReport, noteBallotCaster, owedMotions } from "../coord/motions";
import type { CoordMotion, MotionOutcome, MotionVote } from "../coord/protocol";
import { cfgMotionEnabled } from "../coord/settings";
import motionHeldTemplate from "../prompts/system/motion-held.md" with { type: "text" };
import motionProposedTemplate from "../prompts/system/motion-proposed.md" with { type: "text" };
import motionVerdictTemplate from "../prompts/system/motion-verdict.md" with { type: "text" };
import motionDescription from "../prompts/tools/motion.md" with { type: "text" };
import { isSubagentToolSession } from "../irc/messaging";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import type { ToolSession } from ".";
import type { OutputMeta } from "./output-meta-format";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

const motionSchema = type({
	op: type("'propose' | 'vote' | 'withdraw' | 'list'").describe("operation"),
	"text?": type("string").describe("propose: the action, what it interrupts, for how long"),
	"id?": type("string").describe("vote, withdraw: motion id; optional when only one applies"),
	"vote?": type("'aye' | 'hold' | 'nay'").describe("vote: your answer"),
	"reason?": type("string").describe("vote: required for hold and nay"),
});

export interface MotionToolDetails {
	op: "propose" | "vote" | "withdraw" | "list";
	id?: string;
	vote?: MotionVote;
	outcome?: MotionOutcome;
	/** The job that reports the outcome of a proposed motion. */
	jobId?: string;
	meta?: OutputMeta;
}

export class MotionTool implements AgentTool<typeof motionSchema, MotionToolDetails> {
	readonly name = "motion";
	readonly approval = "read" as const;
	readonly label = "Motion";
	readonly summary = "Put an action that affects other sessions to all of them, or answer one put to you";
	readonly description = prompt.render(motionDescription);
	readonly parameters = motionSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly intent = (args: Partial<typeof motionSchema.infer>) =>
		args.op === "propose"
			? "proposing a motion"
			: args.op === "vote"
				? `voting ${args.vote ?? ""} on a motion`.replace("  ", " ")
				: args.op === "withdraw"
					? "withdrawing a motion"
					: "listing motions";
	readonly #session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	static createIf(session: ToolSession): MotionTool | null {
		return cfgMotionEnabled.get(session.settings) ? new MotionTool(session) : null;
	}

	async execute(_toolCallId: string, params: typeof motionSchema.infer): Promise<AgentToolResult<MotionToolDetails>> {
		const link = coordLink();
		const agent = this.#session.getAgentId?.() ?? MAIN_AGENT_ID;
		try {
			if (params.op === "list") {
				return toolResult<MotionToolDetails>({ op: "list" })
					.text(motionListing(await link.ready(), link.pid))
					.done();
			}
			// A motion speaks for the session, and a subagent sees only its own part of it.
			if (isSubagentToolSession(this.#session)) {
				throw new ToolError(
					"Only the main agent proposes and answers motions. Tell your parent what you need: `agent://Main`.",
				);
			}
			const state = await link.ready();
			if (params.op === "propose") return await this.#propose(agent, params.text?.trim() ?? "");
			if (params.op === "withdraw") {
				const mine = state.motions.filter(
					motion => motion.pid === link.pid && motion.agent === agent && motion.outcome === undefined,
				);
				const id = params.id ?? (mine.length === 1 ? mine[0]!.id : undefined);
				if (!id)
					throw new ToolError(mine.length === 0 ? "This session has no open motion." : "Name the motion: `--id`.");
				const motion = await link.conclude(id, "withdraw", agent);
				return toolResult<MotionToolDetails>({ op: "withdraw", id, outcome: motion.outcome })
					.text(motionReport(link.state, motion, link.pid))
					.done();
			}
			const owed = owedMotions(state, link.pid);
			const held = state.motions.filter(
				motion =>
					motion.outcome === undefined &&
					motion.ballots.some(ballot => ballot.pid === link.pid && ballot.vote === "hold"),
			);
			// One answer owed, or one hold to lift: the id goes without saying.
			const implied =
				owed.length === 1 ? owed[0]!.id : owed.length === 0 && held.length === 1 ? held[0]!.id : undefined;
			const id = params.id ?? implied;
			if (!id) throw new ToolError("Name the motion: `--id`. `motion list` shows the open ones.");
			if (!params.vote) throw new ToolError("An answer is required: `--vote aye`, `hold` or `nay`.");
			const reason = params.reason?.trim();
			if (params.vote !== "aye" && !reason) {
				throw new ToolError(`\`${params.vote}\` needs \`--reason\`: what is in the way, and for how long.`);
			}
			const motion = await link.vote(id, params.vote, reason);
			noteBallotCaster(motion, "agent");
			let text = `Recorded \`${params.vote}\`.\n${motionReport(link.state, motion, link.pid)}`;
			if (params.vote === "hold" && motion.outcome === undefined) {
				text += `\n${prompt.render(motionHeldTemplate, { id }).trim()}`;
			}
			return toolResult<MotionToolDetails>({ op: "vote", id, vote: params.vote, outcome: motion.outcome })
				.text(text)
				.done();
		} catch (error) {
			if (error instanceof CoordUnavailableError) throw new ToolError(error.message);
			if (error instanceof Error && !(error instanceof ToolError)) throw new ToolError(error.message);
			throw error;
		}
	}

	async #propose(agent: string, text: string): Promise<AgentToolResult<MotionToolDetails>> {
		if (!text) throw new ToolError("`--text` is required: the action, what it interrupts, and for how long.");
		const link = coordLink();
		const motion = await link.move(agent, text);
		const id = motion.id;
		if (motion.outcome !== undefined) {
			return toolResult<MotionToolDetails>({ op: "propose", id, outcome: motion.outcome })
				.text(
					prompt
						.render(motionProposedTemplate, {
							settled: true,
							id,
							outcome: motion.outcome,
							proceeds: motionProceeds(motion),
						})
						.trim(),
				)
				.done();
		}
		/** The outcome as the mover reads it; a motion that does not proceed is an error of the wait. */
		const outcome = (settled: CoordMotion): string => {
			const proceeds = motionProceeds(settled);
			const verdict = prompt
				.render(motionVerdictTemplate, { report: motionReport(link.state, settled, link.pid), proceeds })
				.trim();
			if (proceeds) return verdict;
			throw new ToolError(verdict);
		};
		const manager = this.#session.asyncJobManager;
		if (!manager) {
			const settled = await link.settled(motion);
			return toolResult<MotionToolDetails>({ op: "propose", id, outcome: settled.outcome })
				.text(outcome(settled))
				.done();
		}
		let jobId: string;
		try {
			jobId = manager.register(
				"coord",
				`motion #${id}`,
				async ({ signal }) => {
					let settled: CoordMotion;
					try {
						settled = await link.settled(motion, signal);
					} catch (error) {
						// Cancelled: nobody reads the outcome, so stop asking the others.
						if (signal.aborted) await link.conclude(motion, "withdraw", agent).catch(() => {});
						throw error;
					}
					return outcome(settled);
				},
				{ ownerId: agent, intent: `motion: ${text}` },
			);
		} catch (error) {
			await link.conclude(motion, "withdraw", agent).catch(() => {});
			throw error;
		}
		return toolResult<MotionToolDetails>({ op: "propose", id, jobId })
			.text(prompt.render(motionProposedTemplate, { id, asked: motion.voters.length, jobId }).trim())
			.done();
	}
}
