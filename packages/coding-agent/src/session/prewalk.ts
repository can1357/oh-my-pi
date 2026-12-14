import {
	type Agent,
	type AgentMessage,
	type AgentToolResult,
	type AgentTurnEndContext,
	ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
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
import type { PlanModeState } from "../plan-mode/state";
import planYoloHandoffPrompt from "../prompts/system/plan-yolo-handoff.md" with { type: "text" };
import prewalkChecklistPrompt from "../prompts/system/prewalk-checklist.md" with { type: "text" };
import prewalkContinuePrompt from "../prompts/system/prewalk-continue.md" with { type: "text" };
import prewalkPlanPrompt from "../prompts/system/prewalk-plan.md" with { type: "text" };
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import { prewalkWouldBeNoop } from "../thinking/levels";
import { isMCPToolName } from "../tools/builtin-names";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { shortenEmbeddedPaths, shortenPath, TRUNCATE_LENGTHS } from "../utils/render-utils";
import type { PlanProposalHandler } from "../tools/resolve";
import { TOOL_COMMAND_TRANSPORT_TOOLS, toolCommandDispatches } from "../tools/tool-commands";
import { ToolError } from "../tools/tool-errors";
import type { ArmPrewalkOptions, PlanYolo, Prewalk } from "./agent-session-types";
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
export function canArmPrewalkHandoff(toolNames: readonly string[], options?: { allowToolCommands?: boolean }): boolean {
	const allowToolCommands = options?.allowToolCommands ?? true;
	return toolNames.some(
		name =>
			Object.hasOwn(PREWALK_ACTION_TOOLS, name) ||
			(allowToolCommands && Object.hasOwn(TOOL_COMMAND_TRANSPORT_TOOLS, name)),
	);
}

/** Capabilities the prewalk coordinator borrows from its owning session. */
export interface PrewalkCoordinatorHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	model(): Model | undefined;
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined;
	restoreThinkingLevel(level: ConfiguredThinkingLevel | undefined): void;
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
	setModelTemporary(
		model: Model,
		thinkingLevel?: ConfiguredThinkingLevel,
		isCurrent?: () => boolean,
		metadataResolved?: boolean,
	): Promise<boolean>;
	/** An automatic effort change: recorded and published, without taking ownership like a user selection. */
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined): void;
	setActiveToolsByName(names: string[]): Promise<void>;
	/** Re-resolves settings-gated built-ins, so `todo` follows {@link PrewalkCoordinator.ownsTodo}. */
	reconcileBuiltinTools(): Promise<void>;
	restoreNonMCPToolPresentation(
		nonMCPToolNames: string[],
		nonMCPMountedToolNames: string[],
		registeredToolNames: readonly string[],
	): Promise<void>;
	getAllToolNames(): string[];
	getActiveToolNames(): string[];
	getEnabledToolNames(): string[];
	getMountedToolCommandNames(): string[];
	hasBuiltInTool(name: string): boolean;
	getPlanModeState(): PlanModeState | undefined;
	setPlanModeState(state: PlanModeState | undefined): void;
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
	restoreTo: { model: Model; thinkingLevel: ConfiguredThinkingLevel | undefined };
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
	#todoReconciled = false;
	#ownsTodo: boolean;
	#planYolo: PlanYolo | undefined;
	#planYoloPreviousNonMCPPresentation: { enabled: string[]; mounted: string[]; registered: string[] } | undefined;
	#planYoloArmed = false;
	#handoff: PrewalkHandoff | undefined;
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
		const handoff = host.sessionManager.getSessionLocalModelChange();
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
		// A spent startup arm or resumed prewalk handoff still owns the list its target works through.
		this.#ownsTodo = prewalk !== undefined || handoff?.role === PREWALK_MODEL_CHANGE_ROLE;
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

	/** Whether the armed prewalk would perform a model or thinking-level handoff. */
	get willHandoff(): boolean {
		const prewalk = this.#prewalk;
		return prewalk !== undefined && !this.#isNoop(prewalk);
	}

	#isNoop(prewalk: Prewalk): boolean {
		return prewalkWouldBeNoop(
			this.#host.model(),
			this.#host.configuredThinkingLevel(),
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
		this.#todoReconciled = false;
	}

	/**
	 * A later model/effort selection owns the active model, even if its identity is unchanged: it drops the handoff,
	 * cancels a pending auto arm, and supersedes any prewalk switch still in flight. Manual and configured arms stay.
	 */
	releaseHandoff(): void {
		this.#selectionEpoch++;
		if (this.#autoArm && this.#autoArm === this.#prewalk) {
			this.#scrubPlanNudge(undefined, true);
			this.#clearPrewalkState();
		}
		this.#handoff = undefined;
	}

	/** Silently clears active prewalk state on session switch without restoring the outgoing session's model. */
	async clearForSessionSwitch(): Promise<void> {
		if (this.#prewalk) {
			this.#cancelActiveArm(this.#prewalk);
		} else {
			this.#scrubPlanNudge(undefined, true);
			this.#clearPrewalkState();
		}
		this.#selectionEpoch++;
		this.#switching = undefined;
		this.#handoff = undefined;
		this.#autoSuppressed = false;
		this.#warned.clear();
		const nextOwnsTodo = this.#host.sessionManager.getSessionLocalModelChange()?.role === PREWALK_MODEL_CHANGE_ROLE;
		if (this.#ownsTodo !== nextOwnsTodo) {
			this.#ownsTodo = nextOwnsTodo;
			await this.#host.reconcileBuiltinTools();
		}
	}

	/** Retire the outgoing cycle and prepare a configured prewalk for a fresh main session. */
	async resetForNewSession(enabled: boolean): Promise<void> {
		const handoff = this.#handoff;
		this.#autoSuppressed = false;
		this.#warned.clear();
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

	/** Whether the session still sits on the model and effort `handoff` switched to. */
	#onHandoffTarget(handoff: PrewalkHandoff): boolean {
		return (
			routedModelsAreEqual(this.#host.model(), handoff.target) &&
			this.#host.configuredThinkingLevel() === handoff.targetThinkingLevel
		);
	}

	async #restoreSource(handoff: PrewalkHandoff): Promise<void> {
		const { model, thinkingLevel } = handoff.restoreTo;
		if (cfgOffline.get(this.#host.settings) && model.provider !== this.#host.model()?.provider) return;
		const epoch = this.#selectionEpoch;
		try {
			// A selection made while the planning model loads owns the session; do not override it.
			const restored = await this.#switch(
				model,
				thinkingLevel,
				() => this.#selectionEpoch === epoch,
				handoff.escalation !== undefined,
			);
			// Temporary selection treats undefined as "keep/default"; restoration must preserve
			// the original selector, including auto or an explicitly inherited effort.
			if (restored) this.#host.restoreThinkingLevel(thinkingLevel);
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
		this.#continuePending = false;
		this.#continueNudgesSent = 0;
		if (this.#autoArm && this.#autoArm === this.#prewalk) {
			this.#scrubPlanNudge(undefined, true);
			this.#clearPrewalkState();
		}
		if (!handoff?.auto) return;
		this.releaseHandoff();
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
			} else if (!this.#isNoop(resolved)) {
				planner = resolved;
			}
		}
		// Without a planner to move to, the judge runs alongside setup on its usual budget, as under `on`.
		if (!planner) return { decision: this.#judge(request, signal) };
		return { decision: Promise.resolve(await this.#escalate(request, signal, task, isCurrent, planner)) };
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
		const baselineThinkingLevel = this.#host.configuredThinkingLevel() ?? ThinkingLevel.Inherit;
		const epoch = this.#selectionEpoch;
		const prepared = this.#host.prepareAutoPrewalkPlanner(planner.target);
		const decision = await this.#judge(request, signal, cfgPrewalkEscalateTimeoutMs.get(this.#host.settings));
		if (!baseline || !decision?.arm) return decision;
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
		try {
			moved = await this.#switch(model, planner.thinkingLevel, () => this.#selectionEpoch === epoch, true, true);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			this.#warnOnce(
				`Auto-prewalk: could not switch to ${model.provider}/${model.id}: ${reason}; staying on the active model.`,
			);
		}
		if (moved) {
			this.#handoff = {
				target: model,
				targetThinkingLevel: this.#host.configuredThinkingLevel(),
				auto: true,
				restoreTo: { model: baseline, thinkingLevel: baselineThinkingLevel },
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
		const armed = this.#armPending(target.target, target.thinkingLevel);
		if (armed) this.#autoArm = this.#prewalk;
		return armed;
	}

	/** Under `suggest`, the planner `escalate` would move this task to; empty when it would plan on the active model. */
	#escalatePreview(): string {
		const planner = this.#host.resolveAutoPrewalkPlanner();
		return typeof planner === "string" || this.#isNoop(planner)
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
		if (handoff?.escalation)
			return { target: handoff.restoreTo.model, thinkingLevel: handoff.restoreTo.thinkingLevel };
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

		if (!this.#todoReconciled) {
			// The plan nudge (or post-plan prewalk) asks for a todo list, so its turn brings `todo` in;
			// a tool set that still lacks it (an exact host-provided list) leaves the gate open.
			this.#todoReconciled = true;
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
		const sourceThinkingLevel = this.#host.configuredThinkingLevel();
		const auto = this.#autoArm === prewalk;
		// The handoff of a task `escalate` moved to its planner keeps that move's receipt, so the next task returns to
		// where the task started.
		const escalated = auto && this.#handoff?.escalation ? this.#handoff : undefined;
		const epoch = this.#selectionEpoch;
		this.#switching = prewalk;
		const switched = await this.#switch(
			target,
			prewalk.thinkingLevel,
			() => this.#selectionEpoch === epoch,
			escalated !== undefined,
		);
		const disarmed = this.#switching !== prewalk;
		this.#switching = undefined;
		// A newer arm (a re-run `/prewalk`) survives; otherwise this switch consumes its arm.
		const replaced = this.#prewalk !== undefined && this.#prewalk !== prewalk;
		if (!replaced) this.#clearPrewalkState();
		if (!switched) {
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
				targetThinkingLevel: this.#host.configuredThinkingLevel(),
				auto,
				restoreTo: escalated?.restoreTo ?? { model: source, thinkingLevel: sourceThinkingLevel },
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
		model: Model,
		thinkingLevel: ConfiguredThinkingLevel | undefined,
		isCurrent: () => boolean,
		escalated: boolean,
		metadataResolved?: boolean,
	): Promise<boolean> {
		if (!escalated || !routedModelsAreEqual(this.#host.model(), model)) {
			return this.#host.setModelTemporary(model, thinkingLevel, isCurrent, metadataResolved);
		}
		if (!isCurrent()) return false;
		this.#host.setThinkingLevel(thinkingLevel);
		return true;
	}

	#cancelActiveArm(active: Prewalk): void {
		this.#scrubPlanNudge(undefined, true);
		this.#clearPrewalkState();
		if (this.#switching === active) {
			// Cancel the switch in flight; the caller reports or replaces it.
			this.#switching = undefined;
			this.#selectionEpoch++;
		}
	}

	/** Drops a pending prewalk hand-off (e.g. `prewalk.enabled` turned off); no-op when none is armed. */
	disarm(): void {
		const active = this.#prewalk;
		if (!active) return;
		this.#cancelActiveArm(active);
		this.#host.emitNotice(
			"info",
			`Prewalk: disarmed; staying on the active model instead of switching to ${active.target.provider}/${active.target.id}.`,
			"prewalk",
		);
	}

	/**
	 * Arms a prewalk immediately for an explicit slash-command or plan-approval request; takes over a matching
	 * auto arm, or replaces any active arm when `options.replace` is set.
	 */
	arm(target: Model, thinkingLevel?: ConfiguredThinkingLevel, options?: ArmPrewalkOptions): boolean {
		const active = this.#prewalk;
		if (active && !options?.replace) {
			this.#host.emitNotice(
				"info",
				`Prewalk: already armed for ${formatModelStringWithRouting(active.target)}, waiting for the first edit/write.`,
				"prewalk",
			);
			const matches =
				routedModelsAreEqual(active.target, target) &&
				active.thinkingLevel === thinkingLevel &&
				!options?.skipPlanNudge;
			if (matches) this.#autoArm = undefined;
			return matches;
		}
		if (active) {
			this.#cancelActiveArm(active);
		}
		return this.#armPending(target, thinkingLevel, options);
	}

	/**
	 * Arms an inactive prewalk; false for a no-op target. Its plan nudge follows the first completed turn, as at
	 * startup, so the planner investigates before it is told to stop and plan. When `skipPlanNudge` is set (an
	 * approved plan is already active), the deep-plan nudge is skipped while keeping the todo + first-edit gate.
	 */
	#armPending(
		target: Model,
		thinkingLevel: ConfiguredThinkingLevel | undefined,
		options?: ArmPrewalkOptions,
	): boolean {
		const candidate = { target, thinkingLevel };
		if (this.#isNoop(candidate)) {
			this.#disarmNoop(candidate);
			return false;
		}
		this.#prewalk = candidate;
		if (options?.skipPlanNudge) {
			this.#planInjected = true;
			this.#continuePending = true;
			this.#ownsTodo = true;
			const current = this.#host.model();
			const fromLabel = current ? `${current.provider}/${current.id}` : "the planning model";
			this.#host.emitNotice(
				"info",
				`Prewalk: staying on ${fromLabel} through todo + first edit/write, then switching to ${target.provider}/${target.id}.`,
				"prewalk",
			);
			return true;
		}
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
	 */
	async restart(
		source: Model,
		sourceThinkingLevel: ConfiguredThinkingLevel | undefined,
		target: Model,
		targetThinkingLevel: ConfiguredThinkingLevel | undefined,
	): Promise<PrewalkRestartResult> {
		const active = this.#prewalk;
		if (active && (!routedModelsAreEqual(active.target, target) || active.thinkingLevel !== targetThinkingLevel)) {
			this.arm(target, targetThinkingLevel);
			return "rejected";
		}

		await this.#host.setModelTemporary(source, sourceThinkingLevel);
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
		const previousEnabledTools = this.#host.getEnabledToolNames();
		const previousMountedTools = this.#host.getMountedToolCommandNames();
		const previousRegisteredTools = this.#host.getAllToolNames();
		const previousPlanModeState = this.#host.getPlanModeState();
		const planModeState: PlanModeState = {
			enabled: true,
			planFilePath: this.#host.getPlanReferencePath() || "local://PLAN.md",
			workflow: "parallel",
		};
		// PlanYolo's injected write drafts the plan file; it is not a user grant.
		// Publish plan mode before applying the tool set: plan mode confines that
		// write to the plan file, and SessionTools presents `propose` top-level from
		// it when `propose` cannot run as a `bash` command.
		this.#host.setPlanModeState(planModeState);
		// Only the built-in write enforces plan mode's plan-file guard. A shadowing
		// extension `write` would let the plan phase mutate the workspace, so it is
		// left out of the plan tool set.
		const planTools = this.#host.hasBuiltInTool("write")
			? [...previousEnabledTools, "write"]
			: previousEnabledTools.filter(name => name !== "write");
		try {
			await this.#host.setActiveToolsByName([...new Set(planTools)]);
		} catch (error) {
			this.#host.setPlanModeState(previousPlanModeState);
			this.#planYoloArmed = false;
			throw error;
		}
		this.#planYoloPreviousNonMCPPresentation = {
			enabled: previousEnabledTools.filter(name => !isMCPToolName(name)),
			mounted: previousMountedTools.filter(name => !isMCPToolName(name)),
			registered: previousRegisteredTools,
		};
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
		this.#host.setPlanModeState(undefined);
		const previousPresentation = this.#planYoloPreviousNonMCPPresentation;
		try {
			if (previousPresentation) {
				await this.#host.restoreNonMCPToolPresentation(
					previousPresentation.enabled,
					previousPresentation.mounted,
					previousPresentation.registered,
				);
			}
		} catch (error) {
			this.#host.setPlanModeState(state);
			throw error;
		}
		this.#host.setPlanProposalHandler(null);
		this.#planYolo = undefined;
		this.#planYoloPreviousNonMCPPresentation = undefined;
		await this.#host.setModelTemporary(planYolo.target, planYolo.thinkingLevel);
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
