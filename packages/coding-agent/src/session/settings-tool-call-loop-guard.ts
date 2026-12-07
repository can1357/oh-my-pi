import type { AgentTurnEndContext } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { type RepeatedToolCallDetection, ToolCallLoopGuard } from "@oh-my-pi/pi-ai/utils/tool-call-loop-guard";
import type { Settings } from "../config/settings";
import { type BashToolDetails, formatWallTimeNotice } from "../tools/details/bash";
import { stripTrailingNotice } from "../tools/output-meta-format";
import { toolCommandCallName } from "../tools/tool-commands";
import {
	cfgModelToolCallLoopGuardEnabled,
	cfgModelToolCallLoopGuardExemptTools,
	cfgModelToolCallLoopGuardThreshold,
} from "./settings";

/**
 * A bash result without the `[took 12.34s]` notice bash adds to runs of a
 * second or more, so two runs that differ only in duration return the same result.
 */
function withoutWallTimeNotice(result: ToolResultMessage): ToolResultMessage {
	if (result.toolName !== "bash") return result;
	const details = result.details as BashToolDetails | undefined;
	if (details?.wallTimeMs === undefined || details.wallTimeNoticeEmitted === false) return result;
	const notice = formatWallTimeNotice(details.wallTimeMs);
	return {
		...result,
		content: result.content.map(part =>
			part.type === "text" ? { ...part, text: stripTrailingNotice(part.text, notice) } : part,
		),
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
				toolResults: context.toolResults.map(withoutWallTimeNotice),
				injectedContext: (context.additionalMessages?.length ?? 0) > 0,
				unresolvedToolCallIds: context.unresolvedToolCallIds,
			}) ?? null
		);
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
