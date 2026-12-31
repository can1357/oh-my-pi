/**
 * Plan mode for RPC hosts (`--mode rpc` and `--mode rpc-ui`; `--no-ui` hosts get no plan mode).
 *
 * `/plan` enters and leaves plan mode through this controller. While plan mode is on, the agent's
 * `propose` asks the host to approve the plan with an approval-flagged select that names the plan file,
 * so the host can open it, and `/plan-review` asks again for the newest plan while the agent is idle.
 * Only an explicit approve answer approves; any other outcome keeps planning.
 * Plan mode belongs to one transcript: a new, switched or forked session, or a reopened one, starts outside it.
 */
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import {
	normalizePlanTitle,
	type PlanApprovalDetails,
	resolveApprovedPlan,
	resolvePlanTitle,
} from "../../plan-mode/approved-plan";
import { autosaveApprovedPlan } from "../../plan-mode/plan-autosave";
import { listPlanFiles, readPlanFile, resolvePlanFilePath } from "../../plan-mode/plan-files";
import { enterPlanTools, leavePlanTools, type PlanToolSnapshot, snapshotPlanTools } from "../../plan-mode/plan-tools";
import planModeApprovedPrompt from "../../prompts/system/plan-mode-approved.md" with { type: "text" };
import rpcPlanNotApprovedPrompt from "../../prompts/system/rpc-plan-not-approved.md" with { type: "text" };
import type { AgentSession } from "../../session/agent-session";
import type { SessionManager } from "../../session/session-manager";
import type { PlanProposalHandler } from "../../tools/resolve";
import { ToolError } from "../../tools/tool-errors";

const DEFAULT_PLAN_FILE_URL = "local://PLAN.md";
export const RPC_PLAN_APPROVE_OPTION = "Approve and execute";
export const RPC_PLAN_REFINE_OPTION = "Refine plan";
/** Plan lines the approval title previews; the host opens the plan file for the rest. */
const PREVIEW_LINES = 12;
const NO_PLAN = "No plan to review yet. The agent writes it to a local://<slug>-plan.md file in plan mode.";
const REVIEW_BUSY = "The agent is working. Wait for it to finish, or stop it, before reviewing the plan.";
const REVIEW_OPEN = "A plan review is already open.";

/** The approval select the controller asks the host to show. */
export interface RpcPlanApprovalRequest {
	title: string;
	options: string[];
	/** Absolute path of the plan file under review. */
	planFilePath: string;
}

/** Shows a plan approval and resolves the picked option, or `undefined` when it was dismissed or aborted. */
export type RpcPlanApprovalPrompt = (
	request: RpcPlanApprovalRequest,
	signal: AbortSignal,
) => Promise<string | undefined>;

/** The session surface plan mode drives: its journal, plan state, proposal handler and tool roster. */
export type RpcPlanSession = Pick<
	AgentSession,
	| "settings"
	| "isStreaming"
	| "isCompacting"
	| "subscribe"
	| "getPlanModeState"
	| "setPlanModeState"
	| "setPlanProposalHandler"
	| "setPlanReferencePath"
	| "markPlanReferenceSent"
	| "resetPlanReferenceSent"
	| "awaitUserBeforePlanDecision"
	| "sendPlanModeContext"
	| "getEnabledToolNames"
	| "getMountedToolCommandNames"
	| "getAllToolNames"
	| "hasBuiltInTool"
	| "setActiveToolsByName"
	| "restoreNonMCPToolPresentation"
	| "proposeHeadRefresh"
> & {
	sessionManager: Pick<
		SessionManager,
		"appendModeChange" | "getArtifactsDir" | "getSessionId" | "getCwd" | "getBranch"
	>;
};

/** A plan put to the user for approval. */
interface ReviewedPlan {
	planFilePath: string;
	planContent: string;
	title: string;
}

/** How an approval went: the prompt that carries out the plan as approved, a refusal, or a plan mode that ended meanwhile. */
type PlanVerdict = { approvedPrompt: string } | "refused" | "ended";

/** The tool selection before plan mode, restored when it ends. */
interface ToolPresentation extends PlanToolSnapshot {
	/** The transcript plan mode belongs to: a failed restore after a switch moves plan mode to the new one explicitly. */
	sessionId: string;
}

export class RpcPlanController {
	readonly #session: RpcPlanSession;
	readonly #requestApproval: RpcPlanApprovalPrompt;
	/** Closes the open approval when plan mode ends under it. */
	#review: AbortController | undefined;
	/** The tool selection plan mode replaced; set while plan mode is on. */
	#previousTools: ToolPresentation | undefined;
	/** Bumped each time plan mode is left, so an entry still awaiting can tell a reset or session switch overtook it. */
	#epoch = 0;
	/** The tool restore of a plan mode exit still in flight; entering waits for it before it snapshots the tools. */
	#restoring: Promise<void> | undefined;

	/** The `propose` handler installed while plan mode is on. */
	readonly #onProposal: PlanProposalHandler = (title, signal) => this.#handleProposal(title, signal);

	/**
	 * Creates the plan mode controller of one RPC session.
	 *
	 * @param session the session whose plan mode this controller drives
	 * @param requestApproval shows a plan approval to the host
	 */
	constructor(session: RpcPlanSession, requestApproval: RpcPlanApprovalPrompt) {
		this.#session = session;
		this.#requestApproval = requestApproval;
		// A transcript reopened in plan mode starts outside it, as a new, switched or forked one does.
		this.#leaveJournaledPlanMode();
	}

	/**
	 * Leaves plan mode after the session moved to another transcript; the host calls it from the session's switch
	 * reconciler.
	 *
	 * @returns once plan mode and its tool set are reset
	 */
	async reconcileSessionSwitch(): Promise<void> {
		await this.#reset();
		this.#leaveJournaledPlanMode();
	}

	/**
	 * Enters or leaves plan mode; a request for the current state changes nothing.
	 *
	 * @param enabled whether plan mode should be on
	 * @returns once the mode and its tool set are applied
	 */
	async setEnabled(enabled: boolean): Promise<void> {
		if (enabled) await this.#enter();
		else await this.#exit();
	}

	/**
	 * Turns plan mode on with the plan tool set, installs the proposal handler and journals the change.
	 * shortcut: keeps the session's model instead of switching to the `plan` model role as the TUI and ACP do; add the switch (and its restore on reopen) when RPC hosts need it.
	 */
	async #enter(): Promise<void> {
		const session = this.#session;
		// A reset bumps the epoch; a session switch changes the transcript before its reconciler runs that reset.
		// Both are read before any await, so an entry asked for on one transcript never lands on the next.
		const epoch = this.#epoch;
		const sessionId = session.sessionManager.getSessionId();
		const superseded = () => epoch !== this.#epoch || session.sessionManager.getSessionId() !== sessionId;
		// An exit still restoring tools would hand this entry the plan tool set as its snapshot; its failure is the exit's to report.
		await this.#restoring?.catch(() => {});
		if (superseded()) return;
		const previous = session.getPlanModeState();
		if (previous?.enabled) return;

		const planFilePath = previous?.planFilePath ?? DEFAULT_PLAN_FILE_URL;
		// Saved before the switch: a reset during it queues its restore behind the switch on the tool registry.
		const presentation: ToolPresentation = { ...snapshotPlanTools(session), sessionId };
		this.#previousTools = presentation;
		try {
			await enterPlanTools(
				session,
				{
					enabled: true,
					planFilePath,
					workflow: previous?.workflow ?? "parallel",
					reentry: previous !== undefined,
				},
				presentation,
			);
		} catch (error) {
			if (epoch === this.#epoch) this.#previousTools = undefined;
			throw error;
		}
		// A reset or session switch during an await owns leaving plan mode; nothing may land in the new transcript.
		if (superseded()) return;
		session.setPlanProposalHandler(this.#onProposal);
		if (session.isStreaming) {
			await session.sendPlanModeContext({ deliverAs: "steer" });
			if (superseded()) return;
		}
		session.sessionManager.appendModeChange("plan", { planFilePath });
	}

	/**
	 * Turns plan mode off, restores the prior tool set and journals the change.
	 *
	 * @param approvedPlanFilePath the plan approved on the way out, if any
	 */
	async #exit(approvedPlanFilePath?: string): Promise<void> {
		const wasPlanning = this.#session.getPlanModeState()?.enabled === true;
		const sessionId = this.#session.sessionManager.getSessionId();
		const left = await this.#reset();
		// A session switch during the restore moved to a transcript this exit does not belong to.
		if (this.#session.sessionManager.getSessionId() !== sessionId) return;
		if (left && wasPlanning) {
			this.#session.sessionManager.appendModeChange(
				"none",
				approvedPlanFilePath ? { approvedPlanFilePath } : undefined,
			);
		}
	}

	/**
	 * Leaves the plan mode this controller entered, without journaling: closes an open approval and restores the prior tool set.
	 *
	 * @returns whether there was such plan mode to leave
	 */
	async #reset(): Promise<boolean> {
		const session = this.#session;
		const previous = this.#previousTools;
		this.#epoch++;
		// Plan mode this controller did not enter (`--plan-yolo`) belongs to its owner, which restores its own tools.
		if (!previous) return false;
		const state = session.getPlanModeState();
		this.#review?.abort();
		session.setPlanProposalHandler(null);

		// This exit owns the snapshot from here on, so an entry after it saves its own and keeps it.
		this.#previousTools = undefined;
		// A failed restore keeps plan state and its tools, so leaving can be retried.
		// Entries wait for the restore to settle, so none can have replaced the state meanwhile.
		const restoring = leavePlanTools(session, previous);
		this.#restoring = restoring;
		try {
			await restoring;
			return true;
		} catch (error) {
			const sessionId = session.sessionManager.getSessionId();
			if (sessionId !== previous.sessionId) {
				// After a session switch the new transcript starts its own plan mode on its own plan file, and journals it.
				session.setPlanModeState({
					enabled: true,
					planFilePath: DEFAULT_PLAN_FILE_URL,
					workflow: state?.workflow ?? "parallel",
					reentry: false,
				});
				session.sessionManager.appendModeChange("plan", { planFilePath: DEFAULT_PLAN_FILE_URL });
			}
			this.#previousTools = { ...previous, sessionId };
			session.setPlanProposalHandler(this.#onProposal);
			throw error;
		} finally {
			if (this.#restoring === restoring) this.#restoring = undefined;
		}
	}

	/** Records the exit of a transcript whose journal ends in plan mode, which this controller does not restore. */
	#leaveJournaledPlanMode(): void {
		const sessionManager = this.#session.sessionManager;
		const last = sessionManager.getBranch().findLast(entry => entry.type === "mode_change");
		if (last?.type === "mode_change" && last.mode === "plan") sessionManager.appendModeChange("none");
	}

	/** Where the session keeps its plan files. */
	#planFileOptions() {
		const { sessionManager } = this.#session;
		return {
			localProtocolOptions: {
				getArtifactsDir: () => sessionManager.getArtifactsDir(),
				getSessionId: () => sessionManager.getSessionId(),
			},
			cwd: sessionManager.getCwd(),
		};
	}

	/**
	 * Prepares `/plan-review`: finds the newest plan while the agent is idle. Throws the reason when there is
	 * nothing to review now.
	 *
	 * @param execute starts the turn that carries out an approved plan
	 * @param signal closes the review
	 * @returns asks the host and applies the answer; a turn that starts before the answer closes the review
	 */
	async prepareReview(
		execute: (approvedPrompt: string) => Promise<void>,
		signal?: AbortSignal,
	): Promise<() => Promise<void>> {
		const session = this.#session;
		const state = session.getPlanModeState();
		if (!this.#previousTools || !state?.enabled) throw new Error("Plan mode is not active.");
		const epoch = this.#epoch;
		const ended = () => this.#epoch !== epoch || session.getPlanModeState() !== state;
		const assertIdle = () => {
			if (this.#review) throw new Error(REVIEW_OPEN);
			if (session.isStreaming || session.isCompacting) throw new Error(REVIEW_BUSY);
		};
		assertIdle();

		const planFileOptions = this.#planFileOptions();
		const [planFilePath] = await listPlanFiles(planFileOptions);
		const planContent = planFilePath ? await readPlanFile(planFilePath, planFileOptions) : null;
		if (!planFilePath || !planContent?.trim()) throw new Error(NO_PLAN);
		if (ended()) throw new Error("Plan mode is not active.");
		assertIdle();

		const sessionId = session.sessionManager.getSessionId();
		return async () => {
			const turn = new AbortController();
			const unsubscribe = session.subscribe(event => {
				if (event.type === "agent_start") turn.abort();
			});
			let verdict: PlanVerdict;
			try {
				verdict = await this.#askApproval(
					{ planFilePath, planContent, title: resolvePlanTitle({ planContent, planFilePath }).title },
					ended,
					signal,
					turn.signal,
				);
			} finally {
				unsubscribe();
			}
			if (typeof verdict === "string") return;
			// Leaving plan mode took a while: a Stop or another transcript meanwhile must not get the plan's work.
			if (signal?.aborted || session.sessionManager.getSessionId() !== sessionId) {
				session.resetPlanReferenceSent();
				throw new Error("the plan was approved, but stopped before its work started.");
			}
			await execute(verdict.approvedPrompt);
		};
	}

	/**
	 * Asks the host to approve a proposed plan and applies the answer.
	 *
	 * @param title the title the agent passed to `propose`
	 * @param signal aborts with the proposing tool call
	 * @returns the `propose` result the agent reads
	 */
	async #handleProposal(title: string, signal?: AbortSignal): Promise<AgentToolResult<PlanApprovalDetails>> {
		const session = this.#session;
		const state = session.getPlanModeState();
		if (!state?.enabled) throw new ToolError("Plan mode is not active.");
		// Leaving bumps the epoch at once but keeps the state until its tools are gone; re-entering replaces the state.
		const epoch = this.#epoch;
		const ended = () => this.#epoch !== epoch || session.getPlanModeState() !== state;
		// Planning goes on only in a plan mode entered again since this proposal.
		const replanning = () => {
			const current = session.getPlanModeState();
			return current !== state && current?.enabled === true;
		};

		// Find the plan the agent wrote.
		const planFileOptions = this.#planFileOptions();
		const {
			planFilePath,
			planContent,
			title: resolvedTitle,
		} = await resolveApprovedPlan({
			suppliedTitle: title,
			statePlanFilePath: state.planFilePath,
			readPlan: url => readPlanFile(url, planFileOptions),
			listPlanFiles: () => listPlanFiles(planFileOptions),
		});
		const details: PlanApprovalDetails = { planFilePath, title: resolvedTitle, planExists: true };
		const notApproved = (stillPlanning: boolean): AgentToolResult<PlanApprovalDetails> => ({
			content: [
				{
					type: "text",
					text: prompt.render(rpcPlanNotApprovedPrompt, {
						stillPlanning,
						title: normalizePlanTitle(resolvedTitle).title,
					}),
				},
			],
			details,
		});

		// Plan mode may have ended while the plan was read: no approval for a review that no longer applies.
		if (ended()) return notApproved(replanning());

		const verdict = await this.#askApproval({ planFilePath, planContent, title: resolvedTitle }, ended, signal);
		if (verdict === "ended") return notApproved(replanning());
		if (verdict !== "refused") return { content: [{ type: "text", text: verdict.approvedPrompt }], details };
		// The agent waits for the user's feedback on the plan just reviewed.
		session.awaitUserBeforePlanDecision();
		return notApproved(true);
	}

	/**
	 * Asks the host to approve a plan. An approval leaves plan mode and counts the plan as delivered, which is then up
	 * to the caller; any other answer keeps planning on this plan.
	 *
	 * @param plan the plan to approve
	 * @param ended whether the plan mode the plan belongs to is over
	 * @param signal closes the approval, and drops an approval that is not applied yet
	 * @param unanswered closes the approval only while it has no answer
	 * @returns how it went
	 */
	async #askApproval(
		{ planFilePath, planContent, title }: ReviewedPlan,
		ended: () => boolean,
		signal?: AbortSignal,
		unanswered?: AbortSignal,
	): Promise<PlanVerdict> {
		const session = this.#session;
		const planFileOptions = this.#planFileOptions();
		// The approval previews the plan's first lines and closes when `signal` aborts (Stop) or plan mode ends.
		const lines = planContent.split("\n");
		const preview = lines.slice(0, PREVIEW_LINES).join("\n") + (lines.length > PREVIEW_LINES ? "\n…" : "");
		const review = new AbortController();
		this.#review = review;
		let choice: string | undefined;
		try {
			choice = await this.#requestApproval(
				{
					title: `Approve plan "${title}" and start implementation?\n\n${preview}`,
					options: [RPC_PLAN_APPROVE_OPTION, RPC_PLAN_REFINE_OPTION],
					planFilePath: resolvePlanFilePath(planFilePath, planFileOptions),
				},
				AbortSignal.any([review.signal, signal, unanswered].filter(closes => closes !== undefined)),
			);
		} finally {
			if (this.#review === review) this.#review = undefined;
		}

		// An answer applies only to the plan mode it was asked in: leaving and re-entering replaces the state.
		if (ended()) return "ended";
		if (choice === RPC_PLAN_APPROVE_OPTION) {
			// The host may have edited the plan before approving: the agent executes the file as it is now.
			const approvedContent = (await readPlanFile(planFilePath, planFileOptions)) ?? planContent;
			// Plan mode may have ended or the review stopped during the read: the approval no longer applies.
			if (ended()) return "ended";
			if (signal?.aborted) return "refused";
			session.setPlanReferencePath(planFilePath);
			// Before plan mode ends: a prompt sent from then on would add its own copy of the plan.
			session.markPlanReferenceSent();
			try {
				await this.#exit(planFilePath);
			} catch (error) {
				session.resetPlanReferenceSent();
				throw error;
			}
			await autosaveApprovedPlan({
				settings: session.settings,
				cwd: session.sessionManager.getCwd(),
				title,
				planContent: approvedContent,
			}).catch(error => logger.warn("Failed to autosave approved plan", { error }));
			const approvedPrompt = prompt.render(planModeApprovedPrompt, {
				planFilePath,
				planContent: approvedContent,
				contextPreserved: true,
				tools: session.getEnabledToolNames(),
			});
			return { approvedPrompt };
		}

		// Anything else keeps planning, on the plan just reviewed.
		const state = session.getPlanModeState();
		if (state && state.planFilePath !== planFilePath) {
			session.setPlanModeState({ ...state, planFilePath });
			session.sessionManager.appendModeChange("plan", { planFilePath });
		}
		return "refused";
	}
}
