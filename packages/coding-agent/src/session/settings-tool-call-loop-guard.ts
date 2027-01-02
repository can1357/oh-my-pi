import type { AgentTurnEndContext } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import {
	type RepeatedToolCallDetection,
	ToolCallLoopGuard,
	type ToolCallLoopGuardOptions,
	type ToolCallResult,
} from "@oh-my-pi/pi-ai/utils/tool-call-loop-guard";
import type { Settings } from "../config/settings";
import { toolCommandCallName } from "../tools/tool-commands";
import {
	cfgModelToolCallLoopGuardEnabled,
	cfgModelToolCallLoopGuardExemptTools,
	cfgModelToolCallLoopGuardThreshold,
} from "./settings";

/** The guard options the `model.toolCallLoopGuard.*` settings select; `undefined` when the guard is off. */
export function toolCallLoopGuardOptions(settings: Settings): ToolCallLoopGuardOptions | undefined {
	if (cfgModelToolCallLoopGuardEnabled.get(settings) !== true) return undefined;
	const exemptTools = cfgModelToolCallLoopGuardExemptTools
		.get(settings)
		.filter((tool): tool is string => typeof tool === "string" && tool.length > 0);
	return {
		threshold: cfgModelToolCallLoopGuardThreshold.get(settings),
		exemptTools,
		exemptionAlias: toolCommandCallName,
	};
}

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

	/** Records one finished assistant turn; returns the repeat it completes, if any. */
	recordTurn(settings: Settings, context: AgentTurnEndContext | undefined): RepeatedToolCallDetection | null {
		if (context?.message.role !== "assistant") return null;
		return (
			this.#active(settings)?.recordTurn({
				message: context.message,
				toolResults: context.toolResults,
				injectedContext: (context.additionalMessages?.length ?? 0) > 0,
				unresolvedToolCallIds: context.unresolvedToolCallIds,
			}) ?? null
		);
	}

	/**
	 * Records one call a cell made through the eval bridge, under the settings as they stand at this call. `unresolved`:
	 * the call named no tool.
	 */
	recordCall(
		settings: Settings,
		call: ToolCall,
		result: ToolCallResult | undefined,
		unresolved: boolean,
	): RepeatedToolCallDetection | null {
		return this.#active(settings)?.recordCall(call, result, unresolved) ?? null;
	}

	#active(settings: Settings): ToolCallLoopGuard | undefined {
		const options = toolCallLoopGuardOptions(settings);
		if (!options) {
			this.reset();
			this.#onDisabled?.();
			return undefined;
		}
		const settingsKey = `${options.threshold}:${JSON.stringify(options.exemptTools)}`;
		if (!this.#guard || this.#settingsKey !== settingsKey) {
			this.#guard = new ToolCallLoopGuard(options);
			this.#settingsKey = settingsKey;
		}
		return this.#guard;
	}
}
