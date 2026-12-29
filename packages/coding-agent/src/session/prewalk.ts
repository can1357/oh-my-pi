import {
	type Agent,
	type AgentMessage,
	type AgentToolResult,
	type AgentTurnEndContext,
	ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction";
import type { Effort, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { getUpstreamPin, modelsAreEqual, routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import type { AutoPrewalkDecision } from "../auto-prewalk/classifier";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { formatModelString, formatModelStringWithRouting } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import type { LocalProtocolOptions } from "../internal-urls";
import { resolveApprovedPlan } from "../plan-mode/approved-plan";
import { autosaveApprovedPlan } from "../plan-mode/plan-autosave";
import { listPlanFiles, readPlanFile } from "../plan-mode/plan-files";
import { enterPlanTools, leavePlanTools, type PlanToolHost, type PlanToolSnapshot } from "../plan-mode/plan-tools";
import planYoloHandoffPrompt from "../prompts/system/plan-yolo-handoff.md" with { type: "text" };
import prewalkChecklistPrompt from "../prompts/system/prewalk-checklist.md" with { type: "text" };
import prewalkContinuePrompt from "../prompts/system/prewalk-continue.md" with { type: "text" };
import prewalkPlanPrompt from "../prompts/system/prewalk-plan.md" with { type: "text" };
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import { AUTO_THINKING, carriedThinkingLevel, loweredThinkingLevel, prewalkWouldBeNoop } from "../thinking/levels";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { shortenEmbeddedPaths, shortenPath, TRUNCATE_LENGTHS } from "../utils/render-utils";
import type { PlanProposalHandler } from "../tools/resolve";
import { TOOL_COMMAND_TRANSPORT_TOOLS, toolCommandDispatches } from "../tools/tool-commands";
import { ToolError } from "../tools/tool-errors";
import type { PlanYolo, Prewalk } from "./agent-session-types";
import { PREWALK_PLAN_MESSAGE_TYPE } from "./messages";
import { PREWALK_MODEL_CHANGE_ROLE } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { cfgPrewalkAuto, cfgPrewalkAutoTarget, cfgPrewalkEscalateTimeoutMs, PREWALK_INITIAL_TARGET } from "./settings";
const PREWALK_CONTINUE_MESSAGE_TYPE = "prewalk-continue";
const PREWALK_CHECKLIST_MESSAGE_TYPE = "prewalk-checklist";
const MAX_PREWALK_CONTINUE_NUDGES = 2;

/** Hidden plan steering is consumed within the live run and must not reappear after a context rebuild. */
export function isPrewalkPlanNudge(message: AgentMessage): boolean {
	return message.role === "custom" && message.customType === PREWALK_PLAN_MESSAGE_TYPE;
}
const PREWALK_ACTION_TOOLS: Record<string, true> = {
	edit: true,
	write: true,
};
const PLAN_YOLO_HANDOFF_MESSAGE_TYPE = "plan-yolo-handoff";

/**
 * Name of the tool behind a completed result that is a workspace-mutating
 * action arming the prewalk hand-off; undefined when the result does not arm
 * it. A direct `edit`/`write` call counts unless the write touched no files: a
 * subagent messaging its parent through `write agent://…`, a reply, process
 * stdin, or background-work control is coordination, not implementation, and
 * must not hand the plan off. A `bash` run counts only through the tool
 * commands it executed: one whose wrapped tool resolved to the `write`
 * approval tier arms the hand-off, named after that tool. Read-only tool
 * commands — LSP navigation, `debug` inspection, `ast_edit` on internal URLs,
 * `--help` lookups — leave the tier `read` (or absent) and must not switch the
 * model mid-investigation (issue #7312); an unresolved tier declines the switch
 * too. Exec-tier tool commands (test runners, remote commands, and any tool
 * without a declared approval) count no more than a plain shell command, which
 * never arms the hand-off (issue #19002). MCP approval stays conservatively
 * `write`, so an MCP tool the server declared read-only is excluded through the
 * hint its dispatch recorded for the tool that ran.
 */
function prewalkImplementationTool(result: ToolResultMessage): string | undefined {
	if (PREWALK_ACTION_TOOLS[result.toolName]) {
		const details = result.details;
		const touchesNoFiles =
			!!details && typeof details === "object" && "touchesNoFiles" in details && details.touchesNoFiles === true;
		return touchesNoFiles ? undefined : result.toolName;
	}
	return toolCommandDispatches(result.toolName, result).find(
		dispatch => dispatch.mode === "execute" && dispatch.tier === "write" && dispatch.readOnlyHint !== true,
	)?.tool;
}

/**
 * Whether a session limited to `toolNames` can make a call {@link prewalkImplementationTool} counts. Without one the
 * hand-off never fires, so arming would only steer plan/continue nudges the agent cannot act on (issue #16385).
 */
export function canArmPrewalkHandoff(toolNames: readonly string[]): boolean {
	return toolNames.some(
		name => Object.hasOwn(PREWALK_ACTION_TOOLS, name) || Object.hasOwn(TOOL_COMMAND_TRANSPORT_TOOLS, name),
	);
}

/** Capabilities the prewalk coordinator borrows from its owning session. */
export interface PrewalkCoordinatorHost extends PlanToolHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	model(): Model | undefined;
	/** The selected level, `auto` included, without what `chillax` lowers for the running task only. */
	selectedThinkingLevel(): ConfiguredThinkingLevel | undefined;
	/** What a later model switch without a level starts from. */
	requestedThinkingLevel(): ConfiguredThinkingLevel;
	restoreThinkingLevel(
		level: ConfiguredThinkingLevel | undefined,
		requested: ConfiguredThinkingLevel | undefined,
	): void;
	/** Whether what an earlier `chillax` decided for the active model still holds. */
	loweredHeld(): boolean;
	/** The session is back at a level that was {@link loweredHeld}: it holds again. */
	resumeLowered(): void;
	/** A new task starts, or the user named a level: `chillax` no longer caps what runs. */
	endChillax(): void;
	resolveDefaultPrewalk(): Prewalk | undefined;
	/** Resolves `selector` (default `prewalk.autoTarget`); warns and returns undefined when it cannot be used. */
	resolveAutoPrewalkTarget(selector?: string): Prewalk | undefined;
	/** Resolves `prewalk.from` as the `escalate` planner, or says why it cannot be used. */
	resolveAutoPrewalkPlanner(): Prewalk | string;
	/** Loads a planner's runtime metadata and credential, or says why it cannot be used. */
	prepareAutoPrewalkPlanner(model: Model): Promise<Model | string>;
	/** Judges a new task for `prewalk.auto`; undefined when there is nothing to judge. */
	classifyAutoPrewalk(
		request: string,
		signal: AbortSignal,
		timeoutMs?: number,
	): Promise<AutoPrewalkDecision | undefined>;
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
	setModelTemporary(selection: Prewalk, isCurrent?: () => boolean, metadataResolved?: boolean): Promise<boolean>;
	/** An automatic effort change: recorded and published, without taking ownership like a user selection. */
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined, requested?: ConfiguredThinkingLevel): void;
	/** Re-resolves settings-gated built-ins, so `todo` follows {@link PrewalkCoordinator.ownsTodo}. */
	reconcileBuiltinTools(): Promise<void>;
	getActiveToolNames(): string[];
	getPlanReferencePath(): string;
	setPlanProposalHandler(handler: PlanProposalHandler | null): void;
	waitForSessionMessagePersistence(message: AgentMessage): Promise<void>;
	localProtocolOptions(): LocalProtocolOptions;
}

/** Initial state for prewalk and plan-yolo startup flows. */
export interface PrewalkCoordinatorOptions {
	prewalk?: Prewalk;
	planYolo?: PlanYolo;
	/** Keep `prewalk.auto` away from this session until `/new` (`--no-prewalk`). */
	suppressAutoPrewalk?: boolean;
}

/** A completed handoff, or `escalate`'s switch to the planner: where the session went, and where to return. */
interface PrewalkHandoff {
	target: Model;
	targetThinkingLevel: ConfiguredThinkingLevel | undefined;
	/** Armed by `prewalk.auto`: the handoff belongs to one task, so the next task returns to `restoreTo`. */
	auto: boolean;
	/** Where the return goes: the handoff's source, or where the task started before `escalate` moved it. */
	restoreTo: Prewalk;
	/** Whether what `chillax` decided for the model of `restoreTo` held there, so it does again after the return. */
	loweredHeld: boolean;
	/** Set once `escalate` moved this task to its planner: the task and decision, kept for a retried preparation. */
	escalation?: { task: AgentMessage; decision: AutoPrewalkDecision };
}

/** Coordinates one-way model prewalks and automatic plan-yolo handoffs. */

export type PrewalkRestartResult = "armed" | "reset" | "rejected";
export class PrewalkCoordinator {
	readonly #host: PrewalkCoordinatorHost;
	#prewalk: Prewalk | undefined;
	#planInjected = false;
	#continuePending = false;
	#continueNudgesSent = 0;
	#todoSeen = false;
	#ownsTodo: boolean;
	#planYolo: PlanYolo | undefined;
	#planYoloPreviousNonMCPPresentation: PlanToolSnapshot | undefined;
	#planYoloArmed = false;
	#handoff: PrewalkHandoff | undefined;
	/**
	 * The effort asked for before a handoff, kept across further ones until the session returns or the user chooses:
	 * where `/prewalk restart` or `escalate` onto a planning model without a level starts.
	 */
	#requestBeforeHandoff: ConfiguredThinkingLevel | undefined;
	#selectionEpoch = 0;
	/** The arm whose switch is in flight; `disarm()` clears it to cancel that switch and report it itself. */
	#switching: Prewalk | undefined;
	/** The pending arm `prewalk.auto` made, as opposed to a manual or configured one. */
	#autoArm: Prewalk | undefined;
	/** Session-local opt-out from auto-prewalk: `/prewalk off`, or `--no-prewalk` at startup. `/new` clears it. */
	#autoSuppressed: boolean;
	/** Auto-prewalk fallbacks already reported in this session. */
	readonly #warned = new Set<string>();

	constructor(host: PrewalkCoordinatorHost, options: PrewalkCoordinatorOptions = {}) {
		this.#host = host;
		const prewalk = options.prewalk;
		const handoff = prewalk ? host.sessionManager.getSessionLocalModelChange() : undefined;
		// A revived session still on the target its recorded handoff switched to has spent this prewalk;
		// one that starts elsewhere (an explicit startup model, a fallback) keeps the arm.
		const target = prewalk?.target;
		const current = host.model();
		const spent =
			handoff?.role === PREWALK_MODEL_CHANGE_ROLE &&
			target !== undefined &&
			((handoff.model === formatModelStringWithRouting(target) && routedModelsAreEqual(current, target)) ||
				// Legacy handoff entries omitted the upstream route, so they restore unpinned.
				(handoff.model === formatModelString(target) &&
					current !== undefined &&
					modelsAreEqual(current, target) &&
					getUpstreamPin(current) === undefined));
		this.#prewalk = spent ? undefined : prewalk;
		// A spent startup arm still owns the list its target works through.
		this.#ownsTodo = prewalk !== undefined;
		this.#planYolo = options.planYolo;
		this.#autoSuppressed = options.suppressAutoPrewalk === true;
	}

	/** Current prewalk target, if the one-way switch remains armed. */
	get state(): Prewalk | undefined {
		return this.#prewalk;
	}

	/**
	 * Whether prewalk claims the `todo` tool for this session, whatever `todo.enabled` says: its plan nudge asks for
	 * the list, its gate waits on it, and the target works through it after the handoff. Claimed by a startup arm or
	 * the first plan nudge, released by `/new`; the tool registry reads it through `ToolSession.prewalkOwnsTodo`.
	 */
	get ownsTodo(): boolean {
		return this.#ownsTodo;
	}

	/** Whether the session runs with `--plan-yolo`. */
	get planYoloConfigured(): boolean {
		return this.#planYolo !== undefined;
	}

	/** Whether the armed prewalk would perform a model or thinking-level handoff. */
	get willHandoff(): boolean {
		const prewalk = this.#prewalk;
		return prewalk !== undefined && !this.#isNoop(prewalk);
	}

	#isNoop(prewalk: Prewalk): boolean {
		return prewalkWouldBeNoop(
			this.#host.model(),
			this.#host.selectedThinkingLevel(),
			prewalk.target,
			prewalk.thinkingLevel,
		);
	}

	#clearPrewalkState(): void {
		this.#prewalk = undefined;
		this.#autoArm = undefined;
		this.#planInjected = false;
		this.#continuePending = false;
		this.#continueNudgesSent = 0;
		this.#todoSeen = false;
	}

	/**
	 * A later model/effort selection owns the active model, even if its identity is unchanged: it drops the handoff,
	 * cancels a pending auto arm, and supersedes any prewalk switch still in flight. Manual and configured arms stay.
	 */
	releaseHandoff(): void {
		this.#selectionEpoch++;
		this.#dropAutoArm();
		this.#handoff = undefined;
		this.#requestBeforeHandoff = undefined;
	}

	/** Whether an automatic move owns the running task: the next one returns to where this one started. */
	get taskMoved(): boolean {
		return this.#handoff?.auto === true || (this.#switching !== undefined && this.#switching === this.#autoArm);
	}

	/**
	 * `chillax` is about to lower the session's pinned effort to `effort` for good: the one asked for before a manual
	 * handoff drops with it, and the handoff's target still counts as such at the lowered level.
	 */
	lowerRequestBeforeHandoff(effort: Effort): void {
		const request = this.#requestBeforeHandoff;
		if (request !== undefined) {
			this.#requestBeforeHandoff =
				request === ThinkingLevel.Inherit ? effort : loweredThinkingLevel(request, effort);
		}
		const handoff = this.#handoff;
		if (!handoff) return;
		// The target's model at another effort (a resumed transcript's) is not the handoff's. Another model may be a
		// retry fallback, whose return to the target carries the lowered effort over.
		if (routedModelsAreEqual(this.#host.model(), handoff.target) && !this.#onHandoffTarget(handoff)) return;
		const level = handoff.targetThinkingLevel;
		handoff.targetThinkingLevel = level === AUTO_THINKING ? effort : loweredThinkingLevel(level, effort);
	}

	/** The session resumed another transcript: its own requested effort holds, and the task left behind arms nothing. */
	leaveTranscript(): void {
		this.#dropAutoArm();
		this.#requestBeforeHandoff = undefined;
	}

	/** Drops an arm `prewalk.auto` made for a task that is over or no longer owns the model. */
	#dropAutoArm(): void {
		if (!this.#autoArm || this.#autoArm !== this.#prewalk) return;
		this.#scrubPlanNudge(undefined, true);
		this.#clearPrewalkState();
	}

	/** Retire the outgoing cycle and prepare a configured prewalk for a fresh main session. */
	async resetForNewSession(enabled: boolean): Promise<void> {
		const handoff = this.#handoff;
		this.#autoSuppressed = false;
		this.#warned.clear();
		this.#host.endChillax();
		const restoreSource = handoff !== undefined && (enabled || handoff.auto) && this.#onHandoffTarget(handoff);
		this.#scrubPlanNudge(undefined, true);
		this.#clearPrewalkState();
		this.releaseHandoff();
		// Best-effort: /new has already committed the transcript switch, so an
		// unusable planning model must not abort the rest of session setup.
		if (restoreSource) await this.#restoreSource(handoff);
		const prewalk = enabled ? this.#host.resolveDefaultPrewalk() : undefined;
		if (prewalk && this.#isNoop(prewalk)) this.#disarmNoop(prewalk);
		else this.#prewalk = prewalk;
		// A re-armed session keeps the claim; otherwise `todo` follows `todo.enabled` again.
		if (this.#ownsTodo && !this.#prewalk) {
			this.#ownsTodo = false;
			await this.#host.reconcileBuiltinTools();
		}
	}

	/** Whether the session still sits on the model and effort the last handoff switched to. */
	get onHandoffTarget(): boolean {
		return this.#handoff !== undefined && this.#onHandoffTarget(this.#handoff);
	}

	/** Whether the session still sits on the model and effort `handoff` switched to. */
	#onHandoffTarget(handoff: PrewalkHandoff): boolean {
		return (
			routedModelsAreEqual(this.#host.model(), handoff.target) &&
			this.#host.selectedThinkingLevel() === handoff.targetThinkingLevel
		);
	}

	async #restoreSource(handoff: PrewalkHandoff): Promise<void> {
		const { target: model, thinkingLevel, requestedThinkingLevel } = handoff.restoreTo;
		if (cfgOffline.get(this.#host.settings) && model.provider !== this.#host.model()?.provider) return;
		const epoch = this.#selectionEpoch;
		try {
			// A selection made while the planning model loads owns the session; do not override it.
			const restored = await this.#switch(
				handoff.restoreTo,
				() => this.#selectionEpoch === epoch,
				handoff.escalation !== undefined,
			);
			// Temporary selection treats undefined as "keep/default"; restoration must preserve
			// the original selector, including auto or an explicitly inherited effort.
			if (restored) {
				this.#host.restoreThinkingLevel(thinkingLevel, requestedThinkingLevel);
				if (handoff.loweredHeld) this.#host.resumeLowered();
				// A return to an earlier handoff's target leaves the effort asked for before that handoff to a restart.
				if (requestedThinkingLevel === this.#requestBeforeHandoff) this.#requestBeforeHandoff = undefined;
			}
		} catch (error) {
			this.#host.emitNotice(
				"warning",
				`Prewalk: could not restore ${model.provider}/${model.id}: ${error instanceof Error ? error.message : String(error)}`,
				"prewalk",
			);
		}
	}

	/** `/prewalk off`: keep auto-prewalk out of this session until `/new`. */
	suppressAuto(): void {
		this.#autoSuppressed = true;
	}

	/** Effective `prewalk.auto` mode: session opt-outs and plan mode (whose plan-file write would trip a handoff) turn it off. */
	#autoMode(): "off" | "suggest" | "on" | "escalate" {
		if (this.#autoSuppressed || this.#host.getPlanModeState()?.enabled === true) return "off";
		return cfgPrewalkAuto.get(this.#host.settings);
	}

	/**
	 * Starts a new user task. An auto handoff belongs to the task that armed it, so the session returns to where
	 * that task started unless a later explicit selection took ownership. An auto arm the previous task never used is
	 * dropped so this task is judged on its own. Manual and configured arms stay. A retried preparation of the task
	 * `escalate` moved to its planner keeps that move.
	 */
	async beginAutoTask(task: AgentMessage): Promise<void> {
		const handoff = this.#handoff;
		if (handoff?.escalation?.task === task) return;
		this.#host.endChillax();
		this.#continuePending = false;
		this.#continueNudgesSent = 0;
		this.#dropAutoArm();
		if (!handoff?.auto) return;
		// Until the return lands, the effort asked for before the handoff is still what a restart starts from.
		const request = this.#requestBeforeHandoff;
		this.releaseHandoff();
		this.#requestBeforeHandoff = request;
		if (this.#onHandoffTarget(handoff)) await this.#restoreSource(handoff);
	}

	/**
	 * Starts judging a new user task; undefined when auto-prewalk is off for this turn or an arm already owns it.
	 * Resolves once the task is routed: right away, with the judgment still running alongside setup, unless `escalate`
	 * can move the task to its planner, which settles (with any switch) before setup reads the model. Never rejects:
	 * a failed judgment resolves undefined, so the turn proceeds as if auto-prewalk were off.
	 */
	async classifyAuto(
		request: string,
		signal: AbortSignal,
		task: AgentMessage,
		isCurrent: () => boolean,
	): Promise<{ decision: Promise<AutoPrewalkDecision | undefined> } | undefined> {
		const mode = this.#autoMode();
		if (mode === "off" || this.#prewalk !== undefined) return undefined;
		const escalation = this.#handoff?.escalation;
		if (escalation?.task === task) return { decision: Promise.resolve(escalation.decision) };
		let planner: Prewalk | undefined;
		if (mode === "escalate") {
			const resolved = this.#host.resolveAutoPrewalkPlanner();
			if (typeof resolved === "string") {
				this.#warnOnce(`Auto-prewalk: ${resolved}; staying on the active model.`);
			} else if (!this.#isNoop(this.#withRequestBeforeHandoff(resolved))) {
				planner = resolved;
			}
		}
		// Without a planner to move to, the judge runs alongside setup on its usual budget, as under `on`.
		if (!planner) return { decision: this.#judge(request, signal) };
		return { decision: Promise.resolve(await this.#escalate(request, signal, task, isCurrent, planner)) };
	}

	/**
	 * After an earlier handoff, a planner without a level starts from the effort asked for before it, even when the
	 * handoff stayed on the planner's model.
	 */
	#withRequestBeforeHandoff(planner: Prewalk): Prewalk {
		const request = this.#requestBeforeHandoff;
		if (planner.thinkingLevel !== undefined || request === undefined) return planner;
		const { target } = planner;
		// `inherit` spells an unset effort: `undefined` would keep the handoff's.
		const thinkingLevel =
			carriedThinkingLevel(target, request, target.thinking?.defaultLevel) ?? ThinkingLevel.Inherit;
		return { target, thinkingLevel };
	}

	/**
	 * `escalate`: a confidently front-loaded task moves to `prewalk.from` to plan, as an automatic model change the next
	 * task returns from. Setup waits for this, so the judge gets a shorter budget and the planner's metadata and
	 * credential load while it runs. A planner that cannot be used leaves the task on the active model.
	 */
	async #escalate(
		request: string,
		signal: AbortSignal,
		task: AgentMessage,
		isCurrent: () => boolean,
		planner: Prewalk,
	): Promise<AutoPrewalkDecision | undefined> {
		const baseline = this.#host.model();
		// An unset effort (the provider default) is spelled `inherit` in the return target: as a prewalk target,
		// `undefined` means "keep the current effort", which would leave `@initial` on the planner's effort.
		const restoreTo: Prewalk | undefined = baseline && {
			target: baseline,
			thinkingLevel: this.#host.selectedThinkingLevel() ?? ThinkingLevel.Inherit,
			requestedThinkingLevel: this.#host.requestedThinkingLevel(),
		};
		const loweredHeld = this.#host.loweredHeld();
		const epoch = this.#selectionEpoch;
		const prepared = this.#host.prepareAutoPrewalkPlanner(planner.target);
		const decision = await this.#judge(request, signal, cfgPrewalkEscalateTimeoutMs.get(this.#host.settings));
		if (!restoreTo || !decision?.arm) return decision;
		const model = await prepared;
		if (typeof model === "string") {
			this.#warnOnce(`Auto-prewalk: ${model}; staying on the active model.`);
			return decision;
		}
		// The one check before the switch: the prompt still wants routing, and no selection took the session while the
		// judge ran. Once the switch starts, only a newer selection stops it: a switch that lands leaves its receipt, so
		// an abort or a retried preparation still returns to the baseline.
		if (!isCurrent() || this.#selectionEpoch !== epoch) return decision;
		let moved = false;
		const selection = this.#withRequestBeforeHandoff({ ...planner, target: model });
		try {
			moved = await this.#switch(selection, () => this.#selectionEpoch === epoch, true, true);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			this.#warnOnce(
				`Auto-prewalk: could not switch to ${model.provider}/${model.id}: ${reason}; staying on the active model.`,
			);
		}
		if (moved) {
			this.#requestBeforeHandoff ??= restoreTo.requestedThinkingLevel;
			this.#handoff = {
				target: model,
				targetThinkingLevel: this.#host.selectedThinkingLevel(),
				auto: true,
				restoreTo,
				loweredHeld,
				escalation: { task, decision },
			};
		}
		return decision;
	}

	/** Asks the judge; never rejects. Every judgment logs its latency, so the escalate budget can be checked in use. */
	async #judge(request: string, signal: AbortSignal, timeoutMs?: number): Promise<AutoPrewalkDecision | undefined> {
		const started = performance.now();
		const decision = await this.#host.classifyAutoPrewalk(request, signal, timeoutMs).catch((error: unknown) => {
			logger.debug("auto-prewalk: skipped after a failure", {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		});
		logger.debug("auto-prewalk: judged", { ms: Math.round(performance.now() - started), route: decision?.route });
		return decision;
	}

	/**
	 * Applies a decision right before its task is dispatched; synchronous, so nothing can interleave before the
	 * request carries it. `suggest` reports the decision. Under `on` and `escalate`, a confident prewalk arms a handoff
	 * from the active model (the planner, once `escalate` moved there) to the auto target; returns whether it armed.
	 */
	applyAuto(decision: AutoPrewalkDecision | undefined): boolean {
		const mode = this.#autoMode();
		if (!decision || mode === "off" || this.#prewalk !== undefined) return false;
		if (mode === "suggest" || !decision.arm) {
			const chance = decision.probabilities.prewalk.toFixed(2);
			const summary =
				decision.route !== "prewalk"
					? `${decision.route} (prewalk ${chance})`
					: decision.arm
						? `prewalk ${chance}`
						: `prewalk ${chance} (below threshold)`;
			if (mode === "suggest") {
				const preview = decision.arm ? this.#escalatePreview() : "";
				this.#host.emitNotice("info", `Auto-prewalk: ${summary}${preview}`, "prewalk");
			} else logger.debug("auto-prewalk: not armed", { decision: summary });
			return false;
		}
		const target = this.#autoTarget(mode);
		// Already on the target: nothing to hand off, and nothing worth reporting on every task.
		if (!target || this.#isNoop(target)) return false;
		const armed = this.#armPending(target);
		if (armed) this.#autoArm = this.#prewalk;
		return armed;
	}

	/** Under `suggest`, the planner `escalate` would move this task to; empty when it would plan on the active model. */
	#escalatePreview(): string {
		const planner = this.#host.resolveAutoPrewalkPlanner();
		return typeof planner === "string" || this.#isNoop(this.#withRequestBeforeHandoff(planner))
			? ""
			: `; escalate would plan on ${planner.target.provider}/${planner.target.id}`;
	}

	/**
	 * `@initial` returns to where an `escalate` task started. An `escalate` task that never moved is already there, so
	 * there is nothing to hand off; under `on` it warns once and falls back to the default target.
	 */
	#autoTarget(mode: "on" | "escalate"): Prewalk | undefined {
		if (cfgPrewalkAutoTarget.get(this.#host.settings) !== PREWALK_INITIAL_TARGET) {
			return this.#host.resolveAutoPrewalkTarget();
		}
		const handoff = this.#handoff;
		if (handoff?.escalation) {
			return handoff.restoreTo;
		}
		if (mode === "escalate") return undefined;
		const fallback = cfgPrewalkAutoTarget.default;
		this.#warnOnce(
			`Auto-prewalk: target ${PREWALK_INITIAL_TARGET} needs prewalk.auto: escalate; handing off to ${fallback} instead.`,
		);
		return this.#host.resolveAutoPrewalkTarget(fallback);
	}

	#warnOnce(message: string): void {
		if (this.#warned.has(message)) return;
		this.#warned.add(message);
		this.#host.emitNotice("warning", message, "prewalk");
	}

	#disarmNoop(prewalk: Prewalk): void {
		this.#clearPrewalkState();
		this.#host.emitNotice(
			"info",
			`Prewalk: target ${prewalk.target.provider}/${prewalk.target.id} already matches the active model and thinking level; nothing to switch.`,
			"prewalk",
		);
	}

	/** Advances the one-way prewalk switch at a completed assistant-turn boundary. */
	async advanceAtTurnEnd(liveMessages: AgentMessage[], context: AgentTurnEndContext | undefined): Promise<void> {
		const prewalk = this.#prewalk;
		if (!prewalk || context?.message.role !== "assistant") return;
		if (cfgOffline.get(this.#host.settings) && prewalk.target.provider !== this.#host.model()?.provider) {
			this.#scrubPlanNudge(liveMessages);
			this.#clearPrewalkState();
			this.#host.emitNotice(
				"warning",
				"Prewalk disarmed: offline mode restricts handoffs to the active provider.",
				"prewalk",
			);
			return;
		}
		if (this.#isNoop(prewalk)) {
			this.#scrubPlanNudge(liveMessages);
			this.#disarmNoop(prewalk);
			return;
		}
		const todoSucceeded = context.toolResults.some(result => result.toolName === "todo" && !result.isError);
		if (todoSucceeded) this.#todoSeen = true;

		const hasToolResults = context.toolResults.length > 0;
		if (this.#planInjected && hasToolResults) {
			// Only the first nudge is free; later ones need a todo turn (the plan → todo →
			// prose → write flow), so read-only turns cannot re-arm continuation forever.
			if (
				this.#continueNudgesSent === 0 ||
				(todoSucceeded && this.#continueNudgesSent < MAX_PREWALK_CONTINUE_NUDGES)
			) {
				this.#continuePending = true;
			}
		} else if (this.#continuePending) {
			this.#continuePending = false;
			this.#continueNudgesSent++;
			this.#host.agent.steer({
				role: "custom",
				customType: PREWALK_CONTINUE_MESSAGE_TYPE,
				content: prewalkContinuePrompt,
				attribution: "agent",
				display: false,
				timestamp: Date.now(),
			});
		}

		if (!this.#planInjected) {
			// The plan nudge below asks for a todo list, so its turn brings `todo` in; a tool set that still lacks it
			// (an exact host-provided list) leaves the gate open.
			this.#ownsTodo = true;
			if (!this.#host.getActiveToolNames().includes("todo")) {
				await this.#host.reconcileBuiltinTools();
				if (this.#prewalk !== prewalk) return;
			}
		}
		const todoGateOpen = this.#todoSeen || !this.#host.getActiveToolNames().includes("todo");
		let actionTool: string | undefined;
		if (todoGateOpen) {
			for (const result of context.toolResults) {
				actionTool = prewalkImplementationTool(result);
				if (actionTool) break;
			}
		}
		if (!actionTool) {
			if (!this.#planInjected) {
				this.#planInjected = true;
				this.#continuePending = true;
				this.#host.agent.steer({
					role: "custom",
					customType: PREWALK_PLAN_MESSAGE_TYPE,
					content: prewalkPlanPrompt,
					display: false,
					attribution: "agent",
					timestamp: Date.now(),
				});
				this.#host.emitNotice("info", "Prewalk: injected deep-plan nudge.", "prewalk");
			}
			return;
		}

		await this.#host.waitForSessionMessagePersistence(context.message);
		if (this.#prewalk !== prewalk) return;
		for (const toolResult of context.toolResults) {
			await this.#host.waitForSessionMessagePersistence(toolResult);
			if (this.#prewalk !== prewalk) return;
		}
		this.#scrubPlanNudge(liveMessages);
		const target = prewalk.target;
		if (this.#isNoop(prewalk)) {
			this.#disarmNoop(prewalk);
			return;
		}
		const source = this.#host.model();
		const sourceThinkingLevel = this.#host.selectedThinkingLevel();
		const requestedThinkingLevel = this.#host.requestedThinkingLevel();
		const loweredHeld = this.#host.loweredHeld();
		const auto = this.#autoArm === prewalk;
		// The handoff of a task `escalate` moved to its planner keeps that move's receipt, so the next task returns to
		// where the task started.
		const escalated = auto && this.#handoff?.escalation ? this.#handoff : undefined;
		const epoch = this.#selectionEpoch;
		this.#switching = prewalk;
		// The planner's own level ends with its move: a target without one starts from what the task asked for.
		const selection =
			escalated && prewalk.thinkingLevel === undefined
				? {
						...prewalk,
						requestedThinkingLevel: this.#requestBeforeHandoff ?? escalated.restoreTo.requestedThinkingLevel,
					}
				: prewalk;
		// Noted before the switch, so chillax during it lowers this too.
		const requestNoted = this.#requestBeforeHandoff !== undefined;
		this.#requestBeforeHandoff ??= requestedThinkingLevel;
		const switched = await this.#switch(selection, () => this.#selectionEpoch === epoch, escalated !== undefined);
		const disarmed = this.#switching !== prewalk;
		this.#switching = undefined;
		// A newer arm (a re-run `/prewalk`) survives; otherwise this switch consumes its arm.
		const replaced = this.#prewalk !== undefined && this.#prewalk !== prewalk;
		if (!replaced) this.#clearPrewalkState();
		if (!switched) {
			if (!requestNoted) this.#requestBeforeHandoff = undefined;
			// `disarm()` already reported its cancellation, and a newer arm owns what comes next.
			if (disarmed || replaced) return;
			const current = this.#host.model();
			if (!routedModelsAreEqual(current, target)) {
				this.#host.emitNotice(
					"info",
					`Prewalk: cancelled the switch to ${target.provider}/${target.id}; the model or thinking level changed while it was switching.`,
					"prewalk",
				);
				return;
			}
			// The target landed, but a selection during the switch took ownership: implement here, never restore.
			this.#host.emitNotice(
				"info",
				`Prewalk: switched to ${target.provider}/${target.id} after first ${actionTool} call; your selection during the switch keeps the session here.`,
				"prewalk",
			);
			this.#steerChecklist();
			return;
		}
		if (source) {
			this.#handoff = {
				target,
				targetThinkingLevel: this.#host.selectedThinkingLevel(),
				auto,
				restoreTo: escalated?.restoreTo ?? {
					target: source,
					thinkingLevel: sourceThinkingLevel,
					requestedThinkingLevel,
				},
				loweredHeld: escalated?.loweredHeld ?? loweredHeld,
				escalation: escalated?.escalation,
			};
		}
		this.#host.emitNotice(
			"info",
			`Prewalk: switched to ${target.provider}/${target.id} after first ${actionTool} call.`,
			"prewalk",
		);
		this.#steerChecklist();
	}

	#steerChecklist(): void {
		this.#host.agent.steer({
			role: "custom",
			customType: PREWALK_CHECKLIST_MESSAGE_TYPE,
			content: prewalkChecklistPrompt,
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		});
	}

	/**
	 * Moves the session for prewalk. The moves of a task `escalate` routed (to its planner, the handoff, and the
	 * return) only change effort when the model stays, so the provider session survives them; any other move is a
	 * temporary model change.
	 */
	async #switch(
		selection: Prewalk,
		isCurrent: () => boolean,
		escalated: boolean,
		metadataResolved?: boolean,
	): Promise<boolean> {
		if (!escalated || !routedModelsAreEqual(this.#host.model(), selection.target)) {
			return this.#host.setModelTemporary(selection, isCurrent, metadataResolved);
		}
		if (!isCurrent()) return false;
		this.#host.setThinkingLevel(selection.thinkingLevel, selection.requestedThinkingLevel);
		return true;
	}

	/** Drops a pending prewalk hand-off (e.g. `prewalk.enabled` turned off); no-op when none is armed. */
	disarm(): void {
		const active = this.#prewalk;
		if (!active) return;
		this.#scrubPlanNudge(undefined, true);
		this.#clearPrewalkState();
		if (this.#switching === active) {
			// Cancel the switch in flight; it stays silent because this notice already reports it.
			this.#switching = undefined;
			this.#selectionEpoch++;
		}
		this.#host.emitNotice(
			"info",
			`Prewalk: disarmed; staying on the active model instead of switching to ${active.target.provider}/${active.target.id}.`,
			"prewalk",
		);
	}

	/** Arms a prewalk immediately for an explicit slash-command request; it takes over a matching auto arm. */
	arm(target: Model, thinkingLevel?: ConfiguredThinkingLevel): boolean {
		const active = this.#prewalk;
		if (active) {
			this.#host.emitNotice(
				"info",
				`Prewalk: already armed for ${formatModelStringWithRouting(active.target)}, waiting for the first edit/write.`,
				"prewalk",
			);
			const matches = routedModelsAreEqual(active.target, target) && active.thinkingLevel === thinkingLevel;
			if (matches) this.#autoArm = undefined;
			return matches;
		}
		return this.#armPending({ target, thinkingLevel });
	}

	/**
	 * Arms an inactive prewalk; false for a no-op target. Its plan nudge follows the first completed turn, as at
	 * startup, so the planner investigates before it is told to stop and plan.
	 */
	#armPending(candidate: Prewalk): boolean {
		const { target } = candidate;
		if (this.#isNoop(candidate)) {
			this.#disarmNoop(candidate);
			return false;
		}
		this.#prewalk = candidate;
		this.#host.emitNotice(
			"info",
			`Prewalk: armed for ${target.provider}/${target.id} — will switch at the first edit/write once the todo list exists.`,
			"prewalk",
		);
		return true;
	}

	/**
	 * Restores the planning model and reuses or creates the requested one-shot handoff.
	 * A different active arm rejects the restart before the current model changes.
	 * `sourceLevelTyped` marks a planning level the user typed, not one a setting or role brings.
	 */
	async restart(
		source: Model,
		sourceThinkingLevel: ConfiguredThinkingLevel | undefined,
		target: Model,
		targetThinkingLevel: ConfiguredThinkingLevel | undefined,
		{ sourceLevelTyped = false }: { sourceLevelTyped?: boolean } = {},
	): Promise<PrewalkRestartResult> {
		const active = this.#prewalk;
		if (active && (!routedModelsAreEqual(active.target, target) || active.thinkingLevel !== targetThinkingLevel)) {
			this.arm(target, targetThinkingLevel);
			return "rejected";
		}

		const planning: Prewalk = { target: source, thinkingLevel: sourceThinkingLevel };
		const requestedThinkingLevel = sourceThinkingLevel === undefined ? this.#requestBeforeHandoff : undefined;
		const epoch = this.#selectionEpoch;
		let started = false;
		if (requestedThinkingLevel !== undefined) {
			await this.#host.setModelTemporary({ ...planning, requestedThinkingLevel }, () => {
				const current = this.#selectionEpoch === epoch && this.#requestBeforeHandoff === requestedThinkingLevel;
				started ||= current;
				return current;
			});
		}
		// An effort chosen while the planning model loaded replaces the one asked for before the handoff.
		if (!started) await this.#host.setModelTemporary(planning);
		// A typed level is the user's choice, so it runs even in a task that said chillax.
		if (sourceLevelTyped) this.#host.endChillax();
		// The planning model runs at its own level or the one asked for; either is the session's request now.
		this.#requestBeforeHandoff = undefined;
		if (!active) return this.arm(target, targetThinkingLevel) ? "armed" : "reset";
		if (this.#isNoop(active)) {
			this.#scrubPlanNudge();
			this.#disarmNoop(active);
			return "reset";
		}
		return "armed";
	}

	/** Lazily enables plan-yolo's plan phase before the first prompt is built. */
	async armPlanYoloIfNeeded(): Promise<void> {
		if (!this.#planYolo || this.#planYoloArmed) return;
		this.#planYoloArmed = true;
		// PlanYolo's injected write drafts the plan file; it is not a user grant.
		try {
			this.#planYoloPreviousNonMCPPresentation = await enterPlanTools(this.#host, {
				enabled: true,
				planFilePath: this.#host.getPlanReferencePath() || "local://PLAN.md",
				workflow: "parallel",
			});
		} catch (error) {
			this.#planYoloArmed = false;
			throw error;
		}
		this.#host.setPlanProposalHandler(title => this.#finalizePlanYoloProposal(title));
	}

	#scrubPlanNudge(liveMessages?: AgentMessage[], includeContinuation = false): void {
		if (liveMessages) {
			for (let index = liveMessages.length - 1; index >= 0; index--) {
				if (!isPrewalkPlanNudge(liveMessages[index])) continue;
				invalidateMessageCache(liveMessages[index]);
				liveMessages.splice(index, 1);
			}
		}
		const stateMessages = this.#host.agent.state.messages;
		const filtered = stateMessages.filter(message => !isPrewalkPlanNudge(message));
		if (filtered.length !== stateMessages.length) this.#host.agent.replaceMessages(filtered);
		// Delivered continuations are persisted history; only pending ones can be canceled.
		const isPendingNudge = (message: AgentMessage): boolean =>
			isPrewalkPlanNudge(message) ||
			(includeContinuation && message.role === "custom" && message.customType === PREWALK_CONTINUE_MESSAGE_TYPE);
		const steering = this.#host.agent.peekSteeringQueue();
		if (steering.some(isPendingNudge)) {
			this.#host.agent.replaceQueue(
				"steering",
				steering.filter(message => !isPendingNudge(message)),
			);
		}
	}

	async #finalizePlanYoloProposal(title: string): Promise<AgentToolResult<unknown>> {
		const planYolo = this.#planYolo;
		const state = this.#host.getPlanModeState();
		if (!planYolo || !state?.enabled) throw new ToolError("Plan mode is not active.");
		if (cfgOffline.get(this.#host.settings) && planYolo.target.provider !== this.#host.model()?.provider) {
			throw new ToolError("Offline mode restricts plan handoffs to the active provider.");
		}
		const {
			planFilePath,
			planContent,
			title: resolvedTitle,
		} = await resolveApprovedPlan({
			suppliedTitle: title,
			statePlanFilePath: state.planFilePath,
			readPlan: url =>
				readPlanFile(url, {
					localProtocolOptions: this.#host.localProtocolOptions(),
					cwd: this.#host.sessionManager.getCwd(),
				}),
			listPlanFiles: () => listPlanFiles({ localProtocolOptions: this.#host.localProtocolOptions() }),
		});
		let autosavedPlan: string | null = null;
		try {
			autosavedPlan = await autosaveApprovedPlan({
				settings: this.#host.settings,
				cwd: this.#host.sessionManager.getCwd(),
				title: resolvedTitle,
				planContent,
			});
			if (autosavedPlan) {
				const displayPath = truncateToWidth(replaceTabs(shortenPath(autosavedPlan)), TRUNCATE_LENGTHS.CONTENT);
				this.#host.emitNotice("info", `Plan autosaved to ${displayPath}.`, "plan-yolo");
			}
		} catch (error) {
			logger.warn("Failed to autosave approved plan", { error });
			const detail = truncateToWidth(
				shortenEmbeddedPaths(
					replaceTabs(error instanceof Error ? error.message : String(error))
						.replace(/[\r\n]+/g, " ")
						.trim(),
				),
				TRUNCATE_LENGTHS.CONTENT,
			);
			this.#host.emitNotice(
				"warning",
				`Plan autosave failed: ${detail} Continuing with implementation.`,
				"plan-yolo",
			);
		}
		const previousPresentation = this.#planYoloPreviousNonMCPPresentation;
		if (previousPresentation) await leavePlanTools(this.#host, previousPresentation);
		else this.#host.setPlanModeState(undefined);
		this.#host.setPlanProposalHandler(null);
		this.#planYolo = undefined;
		this.#planYoloPreviousNonMCPPresentation = undefined;
		await this.#host.setModelTemporary(planYolo);
		this.#host.emitNotice(
			"info",
			`Plan-yolo: plan approved, switched to ${planYolo.target.provider}/${planYolo.target.id} to implement "${resolvedTitle}".`,
			"plan-yolo",
		);
		this.#host.agent.steer({
			role: "custom",
			customType: PLAN_YOLO_HANDOFF_MESSAGE_TYPE,
			content: prompt.render(planYoloHandoffPrompt, { planFilePath, title: resolvedTitle }),
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		});
		return {
			content: [{ type: "text", text: `Plan approved. Implementing now with ${planYolo.target.id}.` }],
			details: { planFilePath, title: resolvedTitle, planExists: true },
		};
	}
}
