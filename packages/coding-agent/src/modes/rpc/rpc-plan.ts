/**
 * Plan mode for RPC hosts (`--mode rpc` and `--mode rpc-ui`).
 *
 * `/plan` enters and leaves plan mode through this controller. While plan mode is on, the agent's
 * `propose` asks the host to approve the plan with an approval-flagged select that names the plan file,
 * so the host can open it. Only an explicit approve answer approves; any other outcome keeps planning.
 */
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { normalizePlanTitle, type PlanApprovalDetails, resolveApprovedPlan } from "../../plan-mode/approved-plan";
import { autosaveApprovedPlan } from "../../plan-mode/plan-autosave";
import { listPlanFiles, readPlanFile, resolvePlanFilePath } from "../../plan-mode/plan-files";
import rpcPlanNotApprovedPrompt from "../../prompts/system/rpc-plan-not-approved.md" with { type: "text" };
import type { AgentSession } from "../../session/agent-session";
import { ToolError } from "../../tools/tool-errors";

const DEFAULT_PLAN_FILE_URL = "local://PLAN.md";
export const RPC_PLAN_APPROVE_OPTION = "Approve and execute";
export const RPC_PLAN_REFINE_OPTION = "Refine plan";
/** Plan lines the approval title previews; the host opens the plan file for the rest. */
const PREVIEW_LINES = 12;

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

export type RpcPlanSession = Pick<
	AgentSession,
	| "settings"
	| "sessionManager"
	| "getPlanModeState"
	| "setPlanModeState"
	| "setPlanProposalHandler"
	| "setPlanReferencePath"
	| "awaitUserBeforePlanDecision"
	| "setSessionSwitchReconciler"
>;

export class RpcPlanController {
	readonly #session: RpcPlanSession;
	readonly #requestApproval: RpcPlanApprovalPrompt;
	/** Closes the open approval when plan mode ends under it. */
	#review: AbortController | undefined;

	/**
	 * Creates the plan mode controller of one RPC session.
	 *
	 * @param session the session whose plan mode this controller drives
	 * @param requestApproval shows a plan approval to the host
	 */
	constructor(session: RpcPlanSession, requestApproval: RpcPlanApprovalPrompt) {
		this.#session = session;
		this.#requestApproval = requestApproval;
		// A new, switched or forked session starts outside plan mode: planning and an open review never carry over.
		session.setSessionSwitchReconciler(async () => {
			this.#review?.abort();
			session.setPlanProposalHandler(null);
			session.setPlanModeState(undefined);
		});
	}

	/**
	 * Enters or leaves plan mode; a request for the current state changes nothing.
	 *
	 * @param enabled whether plan mode should be on
	 */
	setEnabled(enabled: boolean): void {
		if (enabled) this.#enter();
		else this.#exit();
	}

	/**
	 * Turns plan mode on, installs the proposal handler and journals the change.
	 * shortcut: keeps the session's model instead of switching to the `plan` model role as the TUI and ACP do; add the switch (and its restore on reopen) when RPC hosts need it.
	 */
	#enter(): void {
		const session = this.#session;
		const previous = session.getPlanModeState();
		if (previous?.enabled) return;
		const planFilePath = previous?.planFilePath ?? DEFAULT_PLAN_FILE_URL;
		session.setPlanModeState({
			enabled: true,
			planFilePath,
			workflow: previous?.workflow ?? "parallel",
			reentry: previous !== undefined,
		});
		session.setPlanProposalHandler((title, signal) => this.#handleProposal(title, signal));
		session.sessionManager.appendModeChange("plan", { planFilePath });
	}

	/**
	 * Turns plan mode off, closes an open approval and journals the change.
	 *
	 * @param approvedPlanFilePath the plan approved on the way out, if any
	 */
	#exit(approvedPlanFilePath?: string): void {
		const session = this.#session;
		const wasPlanning = session.getPlanModeState()?.enabled === true;
		this.#review?.abort();
		session.setPlanProposalHandler(null);
		session.setPlanModeState(undefined);
		if (wasPlanning || approvedPlanFilePath) {
			session.sessionManager.appendModeChange("none", approvedPlanFilePath ? { approvedPlanFilePath } : undefined);
		}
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

		// Find the plan the agent wrote and preview its first lines in the approval title.
		const planFileOptions = {
			localProtocolOptions: {
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				getSessionId: () => session.sessionManager.getSessionId(),
			},
			cwd: session.sessionManager.getCwd(),
		};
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
		const lines = planContent.split("\n");
		const preview = lines.slice(0, PREVIEW_LINES).join("\n") + (lines.length > PREVIEW_LINES ? "\n…" : "");

		// The approval closes when the tool call aborts (Stop) or plan mode ends under it.
		const review = new AbortController();
		this.#review = review;
		let choice: string | undefined;
		try {
			choice = await this.#requestApproval(
				{
					title: `Approve plan "${resolvedTitle}" and start implementation?\n\n${preview}`,
					options: [RPC_PLAN_APPROVE_OPTION, RPC_PLAN_REFINE_OPTION],
					planFilePath: resolvePlanFilePath(planFilePath, planFileOptions),
				},
				signal ? AbortSignal.any([signal, review.signal]) : review.signal,
			);
		} finally {
			if (this.#review === review) this.#review = undefined;
		}

		// An answer applies only to the plan mode it was asked in: leaving and re-entering replaces the state.
		const details: PlanApprovalDetails = { planFilePath, title: resolvedTitle, planExists: true };
		const current = session.getPlanModeState();
		const sameReview = current === state;
		if (choice === RPC_PLAN_APPROVE_OPTION && sameReview) {
			// The plan file is approved by path, as in ACP: the user may edit it before approving, and execution reads it.
			session.setPlanReferencePath(planFilePath);
			this.#exit(planFilePath);
			const approvedContent = (await readPlanFile(planFilePath, planFileOptions)) ?? planContent;
			await autosaveApprovedPlan({
				settings: session.settings,
				cwd: session.sessionManager.getCwd(),
				title: resolvedTitle,
				planContent: approvedContent,
			}).catch(error => logger.warn("Failed to autosave approved plan", { error }));
			return {
				content: [
					{
						type: "text",
						text: `Plan approved at ${planFilePath}. Plan mode exited; proceed with the implementation.`,
					},
				],
				details,
			};
		}

		// Anything else keeps planning: point the next planning turn at the plan just reviewed.
		const stillPlanning = current?.enabled === true;
		if (sameReview && stillPlanning && current.planFilePath !== planFilePath) {
			session.setPlanModeState({ ...current, planFilePath });
			session.sessionManager.appendModeChange("plan", { planFilePath });
		}
		// The agent waits for the user's feedback in chat instead of being prompted to ask or propose again.
		if (sameReview && stillPlanning) session.awaitUserBeforePlanDecision();
		const text = prompt.render(rpcPlanNotApprovedPrompt, {
			stillPlanning,
			title: normalizePlanTitle(resolvedTitle).title,
		});
		return { content: [{ type: "text", text }], details };
	}
}
