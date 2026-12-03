import type { AgentTurnEndContext } from "@oh-my-pi/pi-agent-core";
import {
	type RepeatedToolCallDetection,
	type ToolCallLoopDetection,
	ToolCallLoopGuard,
	type ToolCallLoopTurn,
} from "@oh-my-pi/pi-ai/utils/tool-call-loop-guard";
import type { Settings } from "../config/settings";
import { toolCommandCallName } from "../tools/tool-commands";
import {
	cfgModelToolCallLoopGuardEnabled,
	cfgModelToolCallLoopGuardExemptTools,
	cfgModelToolCallLoopGuardThreshold,
} from "./settings";

/**
 * A {@link ToolCallLoopGuard} configured by the `model.toolCallLoopGuard.*` settings and rebuilt
 * when they change. Shared by the primary session's `LoopGuards` and the advisor's loop guard so
 * one knob governs both loops.
 */
export class SettingsToolCallLoopGuard {
	readonly #onDisabled: (() => void) | undefined;
	#guard: ToolCallLoopGuard | undefined;
	#settingsKey: string | undefined;

	/** `onDisabled` runs whenever a turn finds the guard switched off (its detector state is already dropped). */
	constructor(onDisabled?: () => void) {
		this.#onDisabled = onDisabled;
	}

	/** Drop detector state; the next turn starts a fresh guard. */
	reset(): void {
		this.#guard = undefined;
		this.#settingsKey = undefined;
	}

	/** Clear only the multi-turn detector's history. */
	resetCycles(): void {
		this.#guard?.resetCycles();
	}

	/** Records one finished assistant turn; returns the repeat it completes, if any. */
	recordTurn(settings: Settings, context: AgentTurnEndContext | undefined): RepeatedToolCallDetection | null {
		const turn = this.#assistantTurn(context);
		return turn ? (this.#active(settings)?.recordTurn(turn) ?? null) : null;
	}

	/** Records one finished assistant turn; returns the repeat or multi-turn cycle it completes, if any. */
	recordTurnWithCycles(settings: Settings, context: AgentTurnEndContext | undefined): ToolCallLoopDetection | null {
		const turn = this.#assistantTurn(context);
		return turn ? (this.#active(settings)?.recordTurnWithCycles(turn) ?? null) : null;
	}

	/** The finished assistant turn, or undefined when the event did not complete one. */
	#assistantTurn(context: AgentTurnEndContext | undefined): ToolCallLoopTurn | undefined {
		if (context?.message.role !== "assistant") return undefined;
		return {
			message: context.message,
			toolResults: context.toolResults,
			injectedContext: (context.additionalMessages?.length ?? 0) > 0,
			unresolvedToolCallIds: context.unresolvedToolCallIds,
		};
	}

	#active(settings: Settings): ToolCallLoopGuard | undefined {
		if (cfgModelToolCallLoopGuardEnabled.get(settings) !== true) {
			this.reset();
			this.#onDisabled?.();
			return undefined;
		}
		const threshold = cfgModelToolCallLoopGuardThreshold.get(settings);
		const exemptTools = cfgModelToolCallLoopGuardExemptTools
			.get(settings)
			.filter((tool): tool is string => typeof tool === "string" && tool.length > 0);
		const settingsKey = `${threshold}:${JSON.stringify(exemptTools)}`;
		if (!this.#guard || this.#settingsKey !== settingsKey) {
			this.#guard = new ToolCallLoopGuard({ threshold, exemptTools, exemptionAlias: toolCommandCallName });
			this.#settingsKey = settingsKey;
		}
		return this.#guard;
	}
}
