import { clearSubmittedText, runWithDetachedDraft } from "./helpers/draft";
import { feedback } from "../modes/view-model/chrome/status-notice";
import { stripDraftPrefix } from "../modes/view-model/prompt/queue-input";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { serviceTierFamily } from "@oh-my-pi/pi-ai/types";
import { hasKnownNativeToolCalls } from "@oh-my-pi/pi-catalog/compat/native-tool-calls";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { errorMessage, prompt } from "@oh-my-pi/pi-utils";
import {
	formatModelString,
	getModelMatchPreferences,
	type ResolveCliModelResult,
	resolveSessionCliModel,
	splitCliModelSpeed,
} from "../config/model-resolver";
import {
	MODEL_SPEED_TIERS,
	type ModelSpeed,
	modelSpeedError,
	realizesServiceTierSetting,
} from "../config/service-tier";
import type { Settings } from "../config/settings";
import {
	applyModelPreset,
	deleteModelPreset,
	findActiveModelPreset,
	formatModelPresetSwitch,
	getModelPresetNames,
	isValidModelPresetName,
	type ModelPresetSession,
	saveSessionModelPreset,
} from "../config/model-presets";
import { describeLoopCondition } from "../modes/loop-condition";
import { describeLoopLimitRuntime } from "../modes/loop-limit";
import type { InteractiveModeContext } from "../modes/types";
import ratchetKickoffPrompt from "../prompts/ratchet-kickoff.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import { isLocalAgentSession } from "../session/agent-session-handle";
import { modelMentionSelector } from "../session/model-mention-syntax";
import { describePreferredModel } from "../session/retry-fallback-reason";
import type { SamplingParameter } from "../session/session-entries";
import { CLI_THINKING_LEVELS } from "../thinking/cli-levels";
import { getConfiguredThinkingLevelMetadata } from "../thinking/levels";
import { dosePresets, formatDoses, parseDoses } from "./helpers/dose";
import { noThinkingMessage, resolveThinkingArgument } from "./helpers/effort";
import { parseSubcommand, usage } from "./helpers/parse";
import { handleSecurityCommand } from "./helpers/security";
import { inlineChoice, replyHandlers, subcommands, thenClear, toggleTarget } from "./helpers/spec-handlers";
import { buildArgumentCompletions, buildEffortArgumentCompletions } from "./builtin-completions";
import type {
	GoalCommandResult,
	SlashCommandResult,
	SlashCommandRuntime,
	SlashCommandSpec,
	TuiSlashCommandRuntime,
} from "./types";
import { cfgComputerEnabled, cfgRatchetEnabled } from "../tools/settings";
import { COMPUTER_PRELUDE, switchPrelude } from "../eval/mentionable-preludes";
import { cfgPrewalkFrom, cfgPrewalkInto, cfgSkillful } from "../session/settings";
import { formatSlowModeResetClock } from "../session/anthropic-slow-mode";
import { cfgExtendedContext } from "../session/context-settings";
import { cfgGoalEnabled } from "../goals/settings";
import { cfgPlanEnabled } from "../plan-mode/settings";
import { formatKeyHint } from "../ui/keys/hints";

/**
 * Resolve a `/model` / `/switch` / `/prewalk` selector the way `omp bench` and
 * `--model` do: exact `provider/id`, fuzzy ids (`opus`), role aliases (`@smol`,
 * `smol`), and `:level` thinking suffixes. A leading `^` (the composer's model
 * mention completion) is accepted. Unqualified selectors prefer the session's
 * `--models` scope, else the authenticated set, before the full catalog.
 */
function resolveSessionModelSelector(
	selector: string,
	session: AgentSession,
	settings: Settings,
): ResolveCliModelResult {
	const scoped = session.scopedModels.map(entry => entry.model);
	return resolveSessionCliModel({
		cliModel: modelMentionSelector(selector),
		modelRegistry: session.modelRegistry,
		availableModels: scoped.length > 0 ? scoped : undefined,
		settings,
		preferences: getModelMatchPreferences(settings),
	});
}

/** A `/model` or `/switch` selection: the resolved model plus its `:<speed>` suffix, if any. */
type ModelSwitch = ResolveCliModelResult & {
	speed?: ModelSpeed;
	/** The level was typed in the selector (`@smol:high` included), not brought by a role. */
	levelChosen: boolean;
};

/** Whether the user typed the resolved level. */
function typedThinkingLevel({ thinkingLevel, thinkingLevelNotTyped }: ResolveCliModelResult): boolean {
	return thinkingLevel !== undefined && !thinkingLevelNotTyped;
}

/** Resolve a `/model` / `/switch` selector, splitting a `:<speed>` suffix off it as `--model` does (`opus:high:fast`). */
function resolveModelSwitch(selector: string, session: AgentSession, settings: Settings): ModelSwitch {
	const { base, speed } = splitCliModelSpeed(modelMentionSelector(selector), () => session.modelRegistry.getAll());
	const resolved = resolveSessionModelSelector(base, session, settings);
	return { ...resolved, speed, levelChosen: typedThinkingLevel(resolved) };
}

/** TUI `/model <selector>` and `/switch <selector>`: a session-only switch, like a pick in either picker. */
async function switchModelTui(selector: string, ctx: InteractiveModeContext): Promise<void> {
	const { model, thinkingLevel, speed, levelChosen, warning } = resolveModelSwitch(
		selector,
		ctx.session,
		ctx.settings,
	);
	if (!model) {
		ctx.showError(`Unknown model: ${selector}`);
		return;
	}
	const speedError = speed && modelSpeedError(model, speed);
	if (speedError) {
		ctx.showError(speedError);
		return;
	}
	if (warning) ctx.showStatus(warning);
	await ctx.switchSessionModel(model, { thinkingLevel, speed, levelChosen });
}

type ResolvedModel = {
	model: Model<Api>;
	thinkingLevel: ResolveCliModelResult["thinkingLevel"];
	/** The level was typed in the selector, not brought by a role. */
	levelTyped: boolean;
};

/** Resolve a `/prewalk` selector to a model with configured auth, or the reason it cannot be used. */
function resolveAuthedModel(selector: string, runtime: SlashCommandRuntime): ResolvedModel | string {
	const resolved = resolveSessionModelSelector(selector, runtime.session, runtime.settings);
	const { model, thinkingLevel, error } = resolved;
	if (error || !model) return error ?? `Model "${selector}" not found`;
	if (!runtime.session.modelRegistry.hasConfiguredAuth(model)) return `No API key for ${model.provider}/${model.id}`;
	return { model, thinkingLevel, levelTyped: typedThinkingLevel(resolved) };
}

async function outputCurrentModel(runtime: SlashCommandRuntime): Promise<void> {
	const model = runtime.session.model;
	if (!model) return runtime.output("No model is currently selected.");
	const preferred = runtime.session.preferredModel;
	const standIn = preferred ? `\n${describePreferredModel(preferred, Date.now())}.` : "";
	await runtime.output(`Current model: ${model.provider}/${model.id}${standIn}`);
}

/** Apply a model change, report it, and notify the host; failures are reported as `<failure>: <error>`. */
async function changeModel(
	runtime: SlashCommandRuntime,
	failure: string,
	apply: () => Promise<string>,
): Promise<SlashCommandResult> {
	try {
		await runtime.output(await apply());
		await runtime.notifyTitleChanged?.();
		await runtime.notifyConfigChanged?.();
	} catch (err) {
		return usage(`${failure}: ${errorMessage(err)}`, runtime);
	}
}

function modelAutocompleteDescription(runtime: TuiSlashCommandRuntime): string {
	const model = runtime.ctx.viewSession.model;
	return model ? `Model: ${model.provider}/${model.id}` : "Model: none selected";
}

const PLAN_YOLO_REFUSAL = "Plan mode is unavailable in a --plan-yolo session.";

/**
 * Why a text-mode host cannot enter plan mode now, or `undefined` when it can.
 *
 * @param session the session that would enter plan mode
 * @returns the refusal shown to the user, if any
 */
function planModeRefusal(
	session: Pick<AgentSession, "settings" | "restrictToolNames" | "getGoalModeState" | "planYoloConfigured">,
): string | undefined {
	if (!cfgPlanEnabled.get(session.settings)) return "Plan mode is disabled. Enable it in settings (plan.enabled).";
	// `--plan-yolo` approves its own plan; explicit plan mode would lose its approval to it.
	if (session.planYoloConfigured) return PLAN_YOLO_REFUSAL;
	// Plan mode ends with `propose`, which a --no-tools session does not register.
	if (session.restrictToolNames) return "Plan mode is unavailable in a --no-tools session.";
	if (session.getGoalModeState()) return "Exit goal mode first.";
	return undefined;
}

/** TUI handler for a mode command that takes its whole draft as the mode's prompt. */
function draftModeHandler(
	run: (
		ctx: InteractiveModeContext,
		prompt: string | undefined,
		input: TuiSlashCommandRuntime["input"],
	) => Promise<boolean>,
): SlashCommandSpec["handleTui"] {
	return (command, runtime) =>
		runWithDetachedDraft(command, runtime, () => {
			const input = runtime.input;
			const richText = stripDraftPrefix(input?.richText, command.text.length - command.args.length);
			return run(runtime.ctx, command.args || undefined, input && { ...input, richText });
		});
}

/** Whether the session runs on the Ultrafast tier (`ultra`) or on Fast without Ultrafast, as `/fast` and `/ultrafast` report it. */
function speedTierEnabled(
	session: { isUltrafastModeEnabled(): boolean; isFastModeEnabled(): boolean },
	ultra: boolean,
): boolean {
	return ultra ? session.isUltrafastModeEnabled() : !session.isUltrafastModeEnabled() && session.isFastModeEnabled();
}

const completeToggle = buildArgumentCompletions(subcommands({ on: "Enable this mode", off: "Disable this mode" }));

/** Fast and Ultrafast toggle their own tier; the legacy `/fast ultra` always enables Ultrafast. */
function speedToggle(name: "fast" | "ultrafast", description: string): SlashCommandSpec {
	const label = name === "ultrafast" ? "Ultrafast" : "Fast";
	return {
		name,
		inline: true,
		inlineArgumentCompleter: () => completeToggle,
		icon: name === "ultrafast" ? "rocket" : "fast",
		description,
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const session = runtime.ctx.viewSession;
			if (session.model && !realizesServiceTierSetting(MODEL_SPEED_TIERS[name], session.model)) {
				return `${label}: unavailable for ${session.model.id}`;
			}
			if (!isLocalAgentSession(session)) return description;
			return `${label}: ${speedTierEnabled(session, name === "ultrafast") ? "on" : "off"}`;
		},
		...replyHandlers(
			`Usage: /${name} [on|off]\nCheck status with /session info.`,
			(args, session) => {
				const arg = args.toLowerCase();
				const legacyUltra = name === "fast" && arg === "ultra";
				const ultra = name === "ultrafast" || legacyUltra;
				const tier = legacyUltra ? "Ultrafast" : label;
				const model = session.model;
				const enabled = speedTierEnabled(session, ultra);
				const enable = toggleTarget(legacyUltra ? "on" : arg, enabled);
				if (enable === undefined) return undefined;
				const applied = ultra
					? (!enable && (!model || serviceTierFamily(model) !== "openai")) || session.setUltrafastMode(enable)
					: session.setFastMode(enable);
				if (!applied) {
					let error = `${tier} is unavailable for ${model?.id ?? "the current model"}.`;
					if (ultra && model && realizesServiceTierSetting("priority", model)) {
						error += session.isFastModeActive() ? " Fast is already on." : " Use /fast on.";
					}
					return { error };
				}
				if (ultra && enable && model && session.effectiveServiceTier(model) === "priority") {
					return { result: `Ultrafast is unavailable on ${model.id}; fell back to Fast.` };
				}
				return `${tier} mode ${enable ? "enabled" : "disabled"}.`;
			},
			feedback.state,
		),
	};
}

/**
 * `/slow [on|off]` for the active model: the `flex` service tier on
 * OpenAI/Google, subscription low priority (`providers.anthropic.slowMode`
 * `auto`/`off`) on Anthropic. Bare invocation toggles.
 */
function runSlowCommand(args: string, session: AgentSession): string | undefined {
	const enable = toggleTarget(args.toLowerCase(), session.isSlowModeEnabled());
	if (enable === undefined) return undefined;
	const anthropic = session.model?.provider === "anthropic";
	if (!session.setSlowMode(enable)) {
		return "The current model has no slow mode: /slow uses the flex tier on OpenAI/Google models and low priority on Anthropic subscriptions.";
	}
	if (!session.isSlowModeEnabled()) {
		return anthropic
			? "Slow mode off: at your Claude usage limit, requests may get a short wrap-up allowance, then wait for the limit to reset."
			: "Slow mode off.";
	}
	if (!anthropic) return "Slow mode on: requests use the flex tier (lower cost, higher latency).";
	const resetsAtSec = session.getAnthropicSlowModeLane()?.activeResetsAtSec();
	return resetsAtSec !== undefined
		? `Slow mode on: continuing at low priority until your limit resets at ${formatSlowModeResetClock(resetsAtSec)}. Your weekly limit still applies, and responses may pause while waiting for spare capacity.`
		: "Slow mode on: when your Claude subscription hits its session limit and Anthropic offers low priority, requests switch to it after any wrap-up allowance.";
}

/** Tools the ratchet loop needs: the eval kernel hosts `ratchet()`, `task` runs its analyzer. */
const RATCHET_REQUIRED_TOOLS = ["eval", "task"] as const;

/**
 * Arm `/ratchet`: enable the ratchet prelude for this session (override, never persisted) and
 * render the kickoff prompt carrying the user's request as data.
 */
function prepareRatchet(session: AgentSession, request: string): { kickoff: string } | { error: string } {
	const tools = session.getEnabledToolNames();
	const missing = RATCHET_REQUIRED_TOOLS.filter(tool => !tools.includes(tool));
	if (missing.length > 0) return { error: `/ratchet needs the ${missing.join(" and ")} tool active.` };
	const previous = cfgRatchetEnabled.get(session.settings);
	if (!previous) cfgRatchetEnabled.override(session.settings, true);
	if (!session.getEvalPreludes().some(definition => definition.name === "ratchet")) {
		if (!previous) cfgRatchetEnabled.override(session.settings, previous);
		return { error: "The ratchet eval prelude is unavailable in this session." };
	}
	return { kickoff: prompt.render(ratchetKickoffPrompt, { request: request.trim() || undefined, tools }).trim() };
}

function shortDetail(value: string, limit = 48): string {
	const singleLine = value.replace(/\s+/g, " ").trim();
	return singleLine.length <= limit ? singleLine : `${singleLine.slice(0, limit - 1)}…`;
}

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const SAMPLING_PARAMETERS = [
	{
		name: "temperature",
		key: "temperature",
		description: "a finite non-negative number",
		accepts: value => Number.isFinite(value) && value >= 0,
	},
	{ name: "top_p", key: "topP", description: "a number from 0 to 1", accepts: value => value >= 0 && value <= 1 },
	{
		name: "top_k",
		key: "topK",
		description: "a non-negative integer",
		accepts: value => Number.isSafeInteger(value) && value >= 0,
	},
] satisfies ReadonlyArray<{
	name: string;
	key: SamplingParameter;
	description: string;
	accepts: (value: number) => boolean;
}>;

export const BUILTIN_MODE_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "security",
		icon: "shield",
		description: "Plan, run, inspect, import, and compare OMP-native security scans",
		allowArgs: true,
		acpInputHint: "<plan|scan|status|cancel|scans|show|import|export|validate|compare|disposition>",
		subcommands: subcommands({
			plan: "Create an immutable security scan plan",
			scan: "Start a planned or newly planned native scan",
			status: "Show native scan operation status",
			cancel: "Cancel a running native scan",
			scans: "List stored project security scans",
			show: "Render a scan or security:// resource",
			import: "Import SARIF or a Codex Security bundle",
			export: "Export a canonical bundle, SARIF, or report",
			validate: "Validate one finding with OMP-native tools",
			compare: "Compare finding lineage across two scans",
			disposition: "Set a finding disposition with rationale",
		}),
		handle: handleSecurityCommand,
	},
	{
		name: "settings",
		inline: true,
		icon: "settings",
		description: "Open settings menu",
		handleTui: thenClear(ctx => ctx.showSettingsSelector()),
	},
	{
		name: "setup",
		aliases: ["providers"],
		icon: "gear",
		description: "Open provider setup",
		allowArgs: true,
		subcommands: subcommands({
			providers: "Configure sign-in and web search providers",
		}),
		handleTui: thenClear(async (ctx, command) => {
			const args = command.args.trim().toLowerCase();
			if (args === "" || args === "providers") await ctx.showProviderSetup();
			else ctx.showWarning(`Usage: /${command.name} [providers]`);
		}),
	},
	{
		name: "plan",
		icon: "plan",
		description: "Toggle plan mode (agent plans before executing)",
		inlineHint: "[prompt]",
		acpInputHint: "[on|off|prompt]",
		hostFeature: "plan",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (!cfgPlanEnabled.get(runtime.ctx.settings)) return "Plan: disabled in settings";
			if (runtime.ctx.planModeEnabled) {
				const planFile = runtime.ctx.planModePlanFilePath;
				return `Plan: on${planFile ? ` (${path.basename(planFile)})` : ""}`;
			}
			if (runtime.ctx.vibeModeEnabled) return "Plan: blocked by vibe mode";
			if (runtime.ctx.preciseModeEnabled) return "Plan: blocked by precise mode";
			if (runtime.ctx.goalModeEnabled || runtime.ctx.goalModePaused) return "Plan: blocked by goal mode";
			return "Plan: off";
		},
		handle: async (command, runtime) => {
			const { session, setPlanMode } = runtime;
			if (!setPlanMode) return usage("Plan mode is not available in this mode.", runtime);

			// `on` and `off` set the mode, so a repeated request never flips it back; a bare `/plan` toggles.
			const args = command.args.trim();
			const verb = args.toLowerCase();
			const planning = session.getPlanModeState()?.enabled === true;
			let enable = true;
			if (verb === "off") enable = false;
			else if (args === "") enable = !planning;

			// Entering checks what the TUI checks; leaving works unless `--plan-yolo` owns the plan mode.
			if (enable && !planning) {
				const refusal = planModeRefusal(session);
				if (refusal) return usage(refusal, runtime);
				await setPlanMode(true);
			} else if (!enable && planning) {
				// `--plan-yolo` leaves plan mode on its own approval and restores the tools it saved.
				if (session.planYoloConfigured) return usage(PLAN_YOLO_REFUSAL, runtime);
				await setPlanMode(false);
			}

			// `/plan <task>` plans that task once plan mode is on.
			if (args !== "" && verb !== "on" && verb !== "off") return { prompt: args };
			await runtime.output(enable ? "Plan mode on." : "Plan mode off.");
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handlePlanModeCommand(prompt, input)),
	},
	{
		name: "plan-review",
		icon: "plan",
		description: "Re-open the plan review for the latest plan (plan mode only)",
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.planModeEnabled ? "Plan review: available" : "Plan review: plan mode inactive",
		handleTui: thenClear(ctx => ctx.openPlanReview()),
	},
	{
		name: "vibe",
		icon: "wave",
		description: "Toggle vibe mode (direct persistent fast/good worker sessions; read-only toolset)",
		inlineHint: "[prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (runtime.ctx.vibeModeEnabled) return "Vibe: on";
			if (runtime.ctx.planModeEnabled) return "Vibe: blocked by plan mode";
			if (runtime.ctx.preciseModeEnabled) return "Vibe: blocked by precise mode";
			if (runtime.ctx.goalModeEnabled || runtime.ctx.goalModePaused) return "Vibe: blocked by goal mode";
			return "Vibe: off";
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handleVibeModeCommand(prompt, input)),
	},
	{
		name: "precise",
		icon: "precise",
		description: "Toggle precise mode (auto-continues when Jev detects cut corners)",
		inlineHint: "[prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (runtime.ctx.preciseModeEnabled) return "Precise: on";
			if (runtime.ctx.planModeEnabled) return "Precise: blocked by plan mode";
			if (runtime.ctx.vibeModeEnabled) return "Precise: blocked by vibe mode";
			if (runtime.ctx.goalModeEnabled || runtime.ctx.goalModePaused) return "Precise: blocked by goal mode";
			return "Precise: off";
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handlePreciseModeCommand(prompt, input)),
	},
	{
		name: "goal",
		icon: "goal",
		description: "Toggle goal mode (persistent autonomous objective for this session)",
		subcommands: subcommands({
			set: ["Set or replace the goal", "<objective>"],
			show: "Show current goal details",
			pause: "Pause the current goal",
			resume: "Resume a paused goal",
			drop: "Drop the current goal",
			budget: ["Adjust the token budget", "<N|off>"],
		}),
		inlineHint: "[objective]",
		allowArgs: true,
		hostFeature: "goal",
		getTuiAutocompleteDescription: runtime => {
			if (!cfgGoalEnabled.get(runtime.ctx.settings)) return "Goal: disabled in settings";
			if (runtime.ctx.planModeEnabled) return "Goal: blocked by plan mode";
			if (runtime.ctx.vibeModeEnabled) return "Goal: blocked by vibe mode";
			if (runtime.ctx.preciseModeEnabled) return "Goal: blocked by precise mode";
			const state = runtime.ctx.session.getGoalModeState();
			return state ? `Goal: ${state.goal.status} (${shortDetail(state.goal.objective)})` : "Goal: off";
		},
		// Hosts with a goal controller (RPC) own the goal; the handler reports and forwards the first turn's prompt.
		handle: async (command, runtime) => {
			if (!runtime.runGoalCommand) return usage("Goal mode is not available in this mode.", runtime);
			let result: GoalCommandResult;
			try {
				result = await runtime.runGoalCommand(command.args);
			} catch (error) {
				return usage(errorMessage(error), runtime);
			}
			if (result.message) await runtime.output(result.message);
			if (result.prompt) return { prompt: result.prompt };
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handleGoalModeCommand(prompt, input)),
	},
	{
		name: "guided-goal",
		icon: "compass",
		description: "Have the agent interview you in chat, then set up goal mode",
		inlineHint: "[rough objective]",
		allowArgs: true,
		hostFeature: "goal",
		// The host exposes the goal tool; the kickoff then runs as the prompt, as `/ratchet` does.
		handle: async (command, runtime) => {
			if (!runtime.startGuidedGoal) return usage("Goal mode is not available in this mode.", runtime);
			try {
				return { prompt: await runtime.startGuidedGoal(command.args) };
			} catch (error) {
				return usage(errorMessage(error), runtime);
			}
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handleGuidedGoalCommand(prompt, input)),
	},
	{
		name: "loop",
		icon: "loop",
		get description() {
			return `Toggle loop mode. While enabled, the next prompt you send re-submits after every yield. Bound it with a count/duration, or gate it with \`--until '<cmd>'\` / \`--while '<cmd>'\` — the command's exit status decides whether the next iteration runs. ${formatKeyHint("escape")} suspends the ongoing loop. While a loop runs, typed messages steer it once; /loop <prompt> replaces its prompt and a bare /loop disables it.`;
		},
		acpDescription:
			"Toggle loop mode: re-send the next prompt after every yield, bounded by a count or duration or gated by a --while/--until command. Abort pauses the loop; /loop off ends it.",
		inlineHint: "[count|duration] [--while|--until '<cmd>'] [prompt]",
		acpInputHint: "[off] [count|duration] [--while|--until '<cmd>'] [prompt]",
		hostFeature: "loop",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (!runtime.ctx.loopModeEnabled) return "Loop: off";
			if (runtime.ctx.loopModePaused) return "Loop: paused";
			const bounds = [
				runtime.ctx.loopLimit ? describeLoopLimitRuntime(runtime.ctx.loopLimit) : undefined,
				runtime.ctx.loopCondition ? describeLoopCondition(runtime.ctx.loopCondition) : undefined,
			].filter((part): part is string => part !== undefined);
			if (bounds.length > 0) return `Loop: on (${bounds.join(", ")})`;
			if (runtime.ctx.loopPrompt) return "Loop: on (repeating prompt)";
			return "Loop: on (waiting for next prompt)";
		},
		// Hosts that run loops (RPC) own their state; the handler only reports and forwards the first prompt.
		handle: async (command, runtime) => {
			if (!runtime.runLoopCommand) return usage("Loop mode is not available in this mode.", runtime);
			const result = runtime.runLoopCommand(command.args);
			if ("error" in result) return usage(result.error, runtime);
			if (result.message) await runtime.output(result.message);
			if (result.prompt) return { prompt: result.prompt };
		},
		handleTui: async (command, runtime) => {
			const prompt = await runtime.ctx.handleLoopCommand(command.args);
			clearSubmittedText(runtime);
			// Surface any inline prompt so the dispatcher returns it and the normal
			// submit flow runs the first loop iteration (recording it as the loop prompt).
			if (prompt) return { prompt };
		},
	},
	{
		name: "queue",
		icon: "inbox",
		description: "Queue a message for after the agent yields",
		inlineHint: "<message>",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			await runtime.ctx.handleQueueCommand(
				command.args,
				runtime.draftDetached ? { ...runtime.input, text: command.text } : undefined,
			);
		},
	},
	{
		name: "model",
		inline: true,
		aliases: ["models"],
		icon: "model",
		description: "Switch model for this session",
		acpDescription: "Show current model selection",
		inlineHint: "[model]",
		allowArgs: true,
		modelArgument: true,
		getTuiAutocompleteDescription: modelAutocompleteDescription,
		handle: async (command, runtime) => {
			if (!command.args) {
				await outputCurrentModel(runtime);
				return;
			}
			const selector = command.args.trim();
			const {
				model: match,
				thinkingLevel,
				speed,
				levelChosen,
			} = resolveModelSwitch(selector, runtime.session, runtime.settings);
			if (!match) {
				return usage(
					`Unknown model: ${selector}. Use ACP \`session/setModel\` for picker-driven selection or list available models with /model.`,
					runtime,
				);
			}
			const speedError = speed && modelSpeedError(match, speed);
			if (speedError) return usage(speedError, runtime);
			return changeModel(runtime, "Failed to set model", async () => {
				if (thinkingLevel !== undefined && !levelChosen) {
					await runtime.session.setModel(match, undefined, { keepRequestedLevel: true });
				} else await runtime.session.setModel(match);
				if (thinkingLevel !== undefined) {
					if (levelChosen) runtime.session.pickThinkingLevel(thinkingLevel);
					else runtime.session.applyRoleThinkingLevel(thinkingLevel);
				}
				if (speed) runtime.session.setModelSpeed(speed);
				return `Model set to ${match.provider}/${match.id}.`;
			});
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const selector = command.args.trim();
			if (selector) await switchModelTui(selector, runtime.ctx);
			else runtime.ctx.showModelSelector();
		},
	},
	{
		name: "switch",
		inline: true,
		icon: "swap",
		get description() {
			return `Switch model for this session (same as ${formatKeyHint("alt+p")}); accepts fuzzy ids, provider/id, @role, :level, :speed`;
		},
		acpDescription: "Switch model for this session only",
		acpInputHint: "[model]",
		inlineHint: "[model]",
		allowArgs: true,
		modelArgument: true,
		getTuiAutocompleteDescription: modelAutocompleteDescription,
		handle: async (command, runtime) => {
			const selector = command.args.trim();
			if (!selector) {
				await outputCurrentModel(runtime);
				return;
			}
			const { model, thinkingLevel, speed, levelChosen } = resolveModelSwitch(
				selector,
				runtime.session,
				runtime.settings,
			);
			if (!model) return usage(`Unknown model: ${selector}`, runtime);
			const speedError = speed && modelSpeedError(model, speed);
			if (speedError) return usage(speedError, runtime);
			return changeModel(runtime, "Failed to switch model", async () => {
				await runtime.session.setModelTemporary(model, thinkingLevel, {
					fromRole: !levelChosen,
				});
				if (speed) runtime.session.setModelSpeed(speed);
				return `Session-only model: ${formatModelString(model)}.`;
			});
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const selector = command.args.trim();
			if (selector) await switchModelTui(selector, runtime.ctx);
			else runtime.ctx.showModelSelector({ temporaryOnly: true });
		},
	},
	speedToggle("fast", "Toggle fast service (priority tier)"),
	speedToggle("ultrafast", "Toggle Ultrafast service on supported OpenAI-family models"),
	{
		name: "slow",
		inline: true,
		inlineArgumentCompleter: () => completeToggle,
		icon: "fast",
		description:
			"Toggle slow mode: flex tier on OpenAI/Google; on Anthropic, continue at low priority after the Claude session limit",
		allowArgs: true,
		...replyHandlers("Usage: /slow [on|off]\nCheck status with /session info.", runSlowCommand),
	},
	{
		name: "skillful",
		inline: true,
		icon: "compass",
		description: "Toggle listing available skills in the system prompt (session only)",
		acpDescription: "Toggle skill listing",
		acpInputHint: "[on|off|status]",
		subcommands: subcommands({
			on: inlineChoice("List skills in the prompt for this session"),
			off: inlineChoice("Omit the skills listing for this session"),
			status: inlineChoice("Show skill listing status"),
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			`Skill listing: ${cfgSkillful.get(runtime.ctx.viewSession.settings) ? "on" : "off"}`,
		...replyHandlers("Usage: /skillful [on|off|status]", async (args, session, _settings, tui) => {
			const arg = args.trim().toLowerCase();
			if (arg === "status") {
				const state = cfgSkillful.get(session.settings) ? "on" : "off";
				return `Skill listing: ${state}${tui ? "." : " (session override; default from the skillful setting)."}`;
			}
			let enabled: boolean;
			if (arg === "on" || arg === "off") enabled = await session.setSkillful(arg === "on");
			else if (!arg || arg === "toggle") enabled = await session.toggleSkillful();
			else return undefined;
			return `Skill listing ${enabled ? "enabled" : "disabled"} for this session.`;
		}),
	},
	{
		name: "text-tools",
		inline: true,
		icon: "compass",
		description: "Dangerously allow the current model to call tools by writing them as text (saved per model)",
		acpDescription: "Allow tool calls written as text (dangerous)",
		acpInputHint: "[on|off|reset|status]",
		subcommands: subcommands({
			on: inlineChoice("Dangerous: run calls this model writes as text, injected ones included"),
			off: inlineChoice("Refuse them without notices"),
			reset: inlineChoice("Forget what is saved for this model"),
			status: inlineChoice("Show whether they run"),
		}),
		allowArgs: true,
		...replyHandlers("Usage: /text-tools [on|off|reset|status]", async (args, session) => {
			const arg = args.trim().toLowerCase();
			const model = session.model;
			if (!model) return { error: "No model selected." };
			const consent = session.textToolCallConsent;
			if (arg === "on" && hasKnownNativeToolCalls(model)) return { error: consent.status(model) };
			if (arg === "on" || arg === "off" || arg === "reset") {
				consent.set(model, arg === "reset" ? undefined : arg === "on");
				// An in-band dialect carries the tools in the prompt.
				if (session.agent.configuredDialect(model) !== undefined) await session.forceHeadFold();
			} else if (arg && arg !== "status") return undefined;
			return { result: consent.status(model) };
		}),
	},
	{
		name: "extended-context",
		inline: true,
		icon: "expand",
		description: "Toggle extended context windows for this session",
		acpDescription: "Toggle extended context",
		acpInputHint: "[on|off|status]",
		subcommands: subcommands({
			on: inlineChoice("Enable larger context windows"),
			off: inlineChoice("Use default or standard-pricing context windows"),
			status: inlineChoice("Show extended context status"),
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			`Extended context: ${cfgExtendedContext.get(runtime.ctx.viewSession.settings) ? "on" : "off"}`,
		...replyHandlers("Usage: /extended-context [on|off|status]", (args, _session, settings) => {
			const arg = args.trim().toLowerCase();
			const current = cfgExtendedContext.get(settings);
			if (arg === "status") return `Extended context is ${current ? "on" : "off"}.`;
			const enabled = toggleTarget(arg === "toggle" ? "" : arg, current);
			if (enabled === undefined) return undefined;
			// Session-scoped override: a persisted write would resize every running instance's window.
			cfgExtendedContext.override(settings, enabled);
			return `Extended context ${enabled ? "enabled" : "disabled"} for this session.`;
		}),
	},
	{
		name: "computer",
		inline: true,
		inlineArgumentCompleter: () => completeToggle,
		icon: "computer",
		description: "Toggle computer use for this session",
		allowArgs: true,
		// Session-scoped override, never persisted; the session's setting listener reconciles
		// the prompt without a mid-session cache-busting rebuild.
		handle: replyHandlers("Usage: /computer [on|off]\nCheck status with /session info.", (args, session) => {
			const enable = toggleTarget(args.toLowerCase(), cfgComputerEnabled.get(session.settings));
			if (enable === undefined) return undefined;
			if (!switchPrelude(session, COMPUTER_PRELUDE, enable)) return "Computer use is unavailable in this session.";
			return `Computer use ${enable ? "enabled" : "disabled"} for this session.`;
		}).handle,
	},
	{
		name: "ratchet",
		icon: "loop",
		description: "Build (or reuse) an eval for an LLM flow, then hillclimb it unattended",
		inlineHint: "[flow and goal]",
		allowArgs: true,
		handle: (command, runtime) => {
			const armed = prepareRatchet(runtime.session, command.args);
			if ("error" in armed) return usage(armed.error, runtime);
			return { prompt: armed.kickoff };
		},
		handleTui: async (command, runtime) => {
			const { session } = runtime.ctx;
			const armed = prepareRatchet(session, command.args);
			clearSubmittedText(runtime);
			if ("error" in armed) {
				runtime.ctx.showWarning(armed.error);
				return;
			}
			// Same delivery as /guided-goal: the kickoff is a hidden developer message queued behind
			// any in-flight run; the agent's batched `ask` is the first thing the user sees.
			const images = runtime.input?.images?.length ? runtime.input.images : undefined;
			if (session.isStreaming) {
				await session.followUp(armed.kickoff, images, { synthetic: true });
				return;
			}
			try {
				await session.prompt(armed.kickoff, images ? { synthetic: true, images } : { synthetic: true });
			} catch (error) {
				if (!(error instanceof AgentBusyError)) throw error;
				await session.followUp(armed.kickoff, images, { synthetic: true });
			}
		},
	},
	{
		name: "prewalk",
		icon: "prewalk",
		description: "Arm, restart, or cancel a one-shot model handoff",
		allowArgs: true,
		allowFileArgs: false,
		acpDescription: "Arm, restart, or cancel prewalk",
		acpInputHint: "[into] | restart [from] [into] | off",
		subcommands: subcommands({
			restart: [
				"Return to the planning model and re-arm the handoff (default prewalk.from → prewalk.into)",
				"[from] [into]",
			],
			off: "Cancel this session's handoff without changing the active model",
		}),
		handle: async (command, runtime) => {
			const [verb, ...rest] = command.args.trim().split(/\s+/).filter(Boolean);
			const keyword = verb?.toLowerCase();
			const restart = keyword === "restart";
			const off = keyword === "off";
			const args = restart || off ? rest : verb ? [verb, ...rest] : [];
			if (args.length > (restart ? 2 : off ? 0 : 1)) {
				return usage("Usage: /prewalk [into] | restart [from] [into] | off", runtime);
			}
			const { session } = runtime;
			if (off) {
				const armed = session.getPrewalkState() !== undefined;
				session.disarmPrewalk();
				await runtime.output(
					armed
						? "Prewalk off: canceled this session's pending handoff; keeping the active model."
						: "Prewalk already off for this session; keeping the active model.",
				);
				return;
			}
			const into = (restart ? args[1] : args[0]) ?? cfgPrewalkInto.get(runtime.settings);
			const target = resolveAuthedModel(into, runtime);
			if (typeof target === "string") return usage(target, runtime);
			if (!restart) {
				if (session.armPrewalk(target.model, target.thinkingLevel)) {
					await runtime.output(
						`Prewalk on: switching to ${target.model.provider}/${target.model.id} at the next edit/write (todo-gated).`,
					);
				}
				return;
			}
			const from = args[0] ?? cfgPrewalkFrom.get(runtime.settings);
			const source = resolveAuthedModel(from, runtime);
			if (typeof source === "string") return usage(source, runtime);
			const result = await session.restartPrewalk(
				source.model,
				source.thinkingLevel,
				target.model,
				target.thinkingLevel,
				{ sourceLevelTyped: args[0] !== undefined && source.levelTyped },
			);
			if (result === "rejected") return;
			const sourceLabel = `${from} (${source.model.provider}/${source.model.id})`;
			const targetLabel = `${into} (${target.model.provider}/${target.model.id})`;
			await runtime.output(
				result === "armed"
					? `Prewalk restarted: using ${sourceLabel} for planning, then switching to ${targetLabel} at the next edit/write (todo-gated).`
					: `Prewalk reset: using ${sourceLabel}; ${into} resolves to the same model and thinking level, so no handoff was armed.`,
			);
		},
	},
	{
		name: "modelpreset",
		icon: "model",
		description: "Save and switch model presets (role models + thinking level)",
		acpDescription: "Manage model presets",
		acpInputHint: "[list|save|switch|clear|delete] [name]",
		inlineHint: "[save|switch|clear|delete|list] [name]",
		subcommands: subcommands({
			list: "List saved presets",
			save: ["Save the current role models and thinking level", "<name>"],
			switch: ["Apply a saved preset", "<name>"],
			clear: "Leave the current preset for the configured role models",
			delete: ["Delete a saved preset", "<name>"],
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const count = getModelPresetNames(runtime.ctx.settings).length;
			return count > 0 ? `Presets: ${count} saved` : "Presets: none saved";
		},
		handle: async (command, runtime) => {
			const outcome = await runPresetsCommand(command.args, runtime.settings, runtime.session);
			if (outcome.usage) return usage(outcome.message, runtime);
			await runtime.output(outcome.message);
			if (outcome.switched) await runtime.notifyTitleChanged?.();
			if (outcome.changedConfig) await runtime.notifyConfigChanged?.();
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			let args = command.args;
			if (!args.trim()) {
				const names = getModelPresetNames(ctx.settings);
				if (names.length === 0) {
					ctx.showStatus(NO_PRESETS_MESSAGE);
					return;
				}
				const active = findActiveModelPreset(ctx.settings);
				// Preset names never hold spaces or parentheses, so this entry cannot collide with one.
				const options = ctx.settings.sessionModelPreset ? [...names, NO_PRESET_OPTION] : names;
				// Opens on the preset in use; typing filters, as in the other pickers.
				const picked = await ctx.showHookSelector(
					"Switch to model preset",
					options,
					{
						initialIndex: active === undefined ? undefined : Math.max(0, names.indexOf(active)),
						searchable: true,
					},
					{ kind: "user" },
				);
				if (picked === undefined) return;
				args = picked === NO_PRESET_OPTION ? "clear" : `switch ${picked}`;
			}
			const outcome = await runPresetsCommand(args, ctx.settings, ctx.session);
			if (outcome.switched) {
				ctx.statusLine.refresh();
				ctx.updateEditorBorderColor();
			}
			if (outcome.failed || outcome.usage || outcome.shadowed) ctx.showWarning(outcome.message);
			else ctx.showStatus(outcome.message, outcome.changedConfig ? feedback.state : undefined);
		},
	},
	{
		name: "sampling",
		inline: true,
		icon: "gauge",
		description: "Show or set sampling overrides for this session (provider support varies)",
		inlineHint: "[parameter] [value|default]",
		allowArgs: true,
		subcommandOptional: true,
		subcommands: SAMPLING_PARAMETERS.map(({ name, description }) => ({
			name,
			description,
			usage: "[value|default]",
			inline: true,
		})),
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			const { session } = runtime;
			if (!verb) {
				await runtime.output(
					SAMPLING_PARAMETERS.map(({ name, key }) => formatSamplingParameter(name, session.agent[key])).join(", "),
				);
				return;
			}
			const parameter = SAMPLING_PARAMETERS.find(({ name }) => name === verb);
			if (!parameter) return usage("Usage: /sampling [temperature|top_p|top_k] [value|default]", runtime);

			if (rest) {
				if (rest.toLowerCase() === "default") {
					await session.setSamplingOverride(parameter.key, undefined);
				} else {
					const value = Number(rest);
					if (!DECIMAL.test(rest) || !parameter.accepts(value)) {
						return usage(`${parameter.name} expects ${parameter.description}, or default.`, runtime);
					}
					await session.setSamplingOverride(parameter.key, value);
				}
			}
			await runtime.output(formatSamplingParameter(parameter.name, session.agent[parameter.key]));
		},
	},
	{
		name: "dose",
		icon: "gauge",
		description: "Dose the model's neurons for this session, by preset or like L43N1087+0.2",
		inlineHint: "[preset[*scale] | L<layer>N<neuron>±<dose> ... | off]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const { session } = runtime;
			const { model } = session;
			const args = command.args.trim();
			if (args.toLowerCase() === "off") {
				await session.setDoses(undefined);
				await runtime.output("Neuron doses off.");
				return;
			}
			if (!model?.supportsDoses) {
				return usage(`${model?.name ?? "The current model"} does not take neuron doses.`, runtime);
			}
			const presets = dosePresets(model);
			if (args) {
				const parsed = parseDoses(args, presets);
				if ("error" in parsed) return usage(parsed.error, runtime);
				await session.setDoses({ modelId: model.id, neurons: parsed.neurons });
			}
			const { doses } = session;
			await runtime.output(
				doses?.modelId === model.id
					? `Dosing ${formatDoses(doses.neurons)}. /dose off stops.`
					: `No neurons dosed. Presets: ${Object.keys(presets).join(", ")}.`,
			);
		},
	},
	{
		name: "effort",
		inline: true,
		inlineArgumentCompleter: buildEffortArgumentCompletions,
		icon: "gauge",
		get description() {
			return `Set reasoning effort (thinking level, intelligence) for this session; ${formatKeyHint("shift+tab")} cycles levels`;
		},
		acpDescription: "Set or show reasoning effort (thinking level, intelligence)",
		acpInputHint: "[level]",
		inlineHint: "[level]",
		allowArgs: true,
		subcommands: CLI_THINKING_LEVELS.map(level => ({
			name: level,
			description: getConfiguredThinkingLevelMetadata(level).description,
		})),
		getTuiAutocompleteDescription: runtime =>
			`Thinking: ${runtime.ctx.viewSession.configuredThinkingLevel() ?? "model default"}`,
		handle: async (command, runtime) => {
			const session = runtime.session;
			if (!command.args.trim()) {
				await runtime.output(
					session.model?.reasoning
						? `Thinking: ${session.configuredThinkingLevel() ?? "model default"}\nAvailable: ${session.getAvailableEffortSelectors().join(", ")}`
						: noThinkingMessage(session),
				);
				return;
			}
			const resolved = resolveThinkingArgument(session, command.args);
			if ("error" in resolved) return usage(resolved.error, runtime);
			session.pickThinkingLevel(resolved.level);
			await runtime.output(`Thinking set to ${resolved.level}.`);
			// `pickThinkingLevel` emits `thinking_level_changed`, which hosts with a
			// session-lifetime subscription (ACP) already turn into a config push.
			await runtime.notifyConfigChanged?.({ handledBySessionEvent: true });
		},
		handleTui: (command, runtime) => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			const session = ctx.viewSession;
			if (!command.args.trim()) {
				if (session.model?.reasoning) ctx.showThinkingSelector();
				else ctx.showStatus(noThinkingMessage(session));
				return;
			}
			const resolved = resolveThinkingArgument(session, command.args);
			if ("error" in resolved) {
				ctx.showError(resolved.error);
				return;
			}
			// thinking_level_changed refreshes the status line and editor border.
			session.pickThinkingLevel(resolved.level);
			ctx.showStatus(`Thinking set to ${resolved.level}.`, feedback.state);
		},
	},
];

function formatSamplingParameter(name: string, value: number | undefined): string {
	return `${name}: ${value ?? "provider default"}`;
}

const NO_PRESETS_MESSAGE = "No model presets saved. Use /modelpreset save <name> to create one.";
const NO_PRESET_OPTION = "(no preset: configured role models)";

interface PresetsCommandOutcome {
	message: string;
	shadowed?: boolean;
	usage?: boolean;
	failed?: boolean;
	switched?: boolean;
	changedConfig?: boolean;
}

/** Shared by the ACP and TUI handlers of `/modelpreset`; `args` is everything after the command name. */
async function runPresetsCommand(
	args: string,
	settings: Settings,
	session: ModelPresetSession,
): Promise<PresetsCommandOutcome> {
	const [sub = "list", ...rest] = args.trim().split(/\s+/).filter(Boolean);
	const name = rest.join(" ");
	if (sub === "list") {
		const names = getModelPresetNames(settings);
		return { message: names.length > 0 ? `Model presets: ${names.join(", ")}` : NO_PRESETS_MESSAGE };
	}
	if (sub === "clear") {
		if (name) return { message: "Usage: /modelpreset clear", usage: true };
		const result = await applyModelPreset(settings, session, undefined);
		return {
			message: formatModelPresetSwitch(undefined, result),
			failed: result.kind !== "switched",
			switched: result.kind === "switched",
			changedConfig: result.kind === "switched" || result.kind === "failed",
		};
	}
	if (sub !== "save" && sub !== "switch" && sub !== "delete") {
		return {
			message: "Usage: /modelpreset [list | save <name> | switch <name> | clear | delete <name>]",
			usage: true,
		};
	}
	if (!name) return { message: `Usage: /modelpreset ${sub} <name>`, usage: true };
	if (sub === "save") {
		if (!isValidModelPresetName(name)) {
			return { message: `Invalid preset name "${name}": use a letter, then letters, digits, - or _`, usage: true };
		}
		return { ...saveSessionModelPreset(settings, session, name), changedConfig: true };
	}
	if (sub === "switch") {
		const result = await applyModelPreset(settings, session, name);
		return {
			message: formatModelPresetSwitch(name, result),
			failed: result.kind !== "switched",
			switched: result.kind === "switched",
			changedConfig: result.kind === "switched" || result.kind === "failed",
		};
	}
	const result = deleteModelPreset(settings, name);
	if (result === "deleted") return { message: `Deleted model preset "${name}"`, changedConfig: true };
	if (result === "project") {
		return { message: `Preset "${name}" is defined by a project or --config file; remove it there`, failed: true };
	}
	return { message: `Preset not found: ${name}`, failed: true };
}
