import type { AgentMessage, AgentTurnEndContext } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import {
	cfgModelToolCallLoopGuardEnabled,
	cfgModelToolCallLoopGuardExemptTools,
	cfgModelToolCallLoopGuardThreshold,
} from "../session/settings";
import { SettingsToolCallLoopGuard } from "../session/settings-tool-call-loop-guard";
import { renderToolCallLoopRedirect } from "../session/tool-call-loop-redirect";
import { toolCommandCallName } from "../tools/tool-commands";

/** Capabilities the advisor loop guard borrows from its agent. */
export interface AdvisorLoopGuardHost {
	settings: Settings;
	/** Advisor name, for log attribution only. */
	name: string;
	/** The advisor agent's live context array. */
	liveMessages(): AgentMessage[];
	/** Appends to the advisor agent's live context. */
	appendMessage(message: AgentMessage): void;
	/** Stops the current advisor review without retrying it as a provider failure. */
	abort(reason: Error): void;
}

/**
 * Bounds repeated calls and consecutive tool errors inside an advisor's private
 * `Agent` loop. Tool error results don't count as provider failures in
 * `AdvisorRuntime`. The advisor uses the same `model.toolCallLoopGuard.*`
 * settings as the primary, but only the advisor bounds a streak of errors.
 */
export class AdvisorLoopGuard {
	readonly #host: AdvisorLoopGuardHost;
	readonly #guard = new SettingsToolCallLoopGuard(() => {
		this.#redirectIssued = false;
		this.#consecutiveErrors = 0;
	});
	#redirectIssued = false;
	#consecutiveErrors = 0;

	constructor(host: AdvisorLoopGuardHost) {
		this.#host = host;
	}

	/** Clear detector and escalation state at an advisor update/context boundary. */
	reset(): void {
		this.#guard.reset();
		this.#redirectIssued = false;
		this.#consecutiveErrors = 0;
	}
	/** Records a completed turn, correcting repeated calls or stopping a run of errors. */
	recordTurn(messages: AgentMessage[], context: AgentTurnEndContext | undefined): void {
		const detection = this.#guard.recordTurn(this.#host.settings, context);
		if (!detection) {
			this.#recordToolErrors(context);
			return;
		}
		if (this.#redirectIssued) {
			logger.warn("advisor ignored tool-call loop redirect; aborting update", {
				advisor: this.#host.name,
				toolName: detection.toolName,
				count: detection.count,
			});
			this.#host.abort(new Error(`Advisor repeated ${detection.toolName} after a loop redirect`));
			this.reset();
			return;
		}
		logger.warn("advisor tool-call loop detected", {
			advisor: this.#host.name,
			toolName: detection.toolName,
			count: detection.count,
		});
		// Give the existing corrective precedence when both bounds trip together.
		// Re-arm both so the next request has a chance to make progress.
		this.reset();
		this.#redirectIssued = true;
		// A `user` message, not the primary's custom one: the advisor agent runs
		// the default LLM converter, which keeps only LLM-native roles — a custom
		// message would be dropped before the request and correct nothing.
		const redirect: UserMessage = {
			role: "user",
			content: [{ type: "text", text: renderToolCallLoopRedirect(detection) }],
			synthetic: true,
			attribution: "agent",
			timestamp: Date.now(),
		};
		messages.push(redirect);
		// The loop hands over its live array; a caller passing a detached snapshot
		// still needs the corrective in the context the next request reads.
		if (this.#host.liveMessages() !== messages) this.#host.appendMessage(redirect);
	}

	#recordToolErrors(context: AgentTurnEndContext | undefined): void {
		const settings = this.#host.settings;
		if (
			context?.message.role !== "assistant" ||
			!context.willContinue ||
			context.toolResults.length === 0 ||
			!cfgModelToolCallLoopGuardEnabled.get(settings)
		) {
			return;
		}
		const exemptTools = cfgModelToolCallLoopGuardExemptTools.get(settings);
		const threshold = Math.max(2, Math.trunc(cfgModelToolCallLoopGuardThreshold.get(settings)));
		for (const result of context.toolResults) {
			if (!result.isError) {
				this.#consecutiveErrors = 0;
				continue;
			}
			if (
				exemptTools.length > 0 &&
				result.noop !== true &&
				!context.unresolvedToolCallIds?.includes(result.toolCallId)
			) {
				if (exemptTools.includes(result.toolName)) continue;
				const call = context.message.content.find(
					part => part.type === "toolCall" && part.id === result.toolCallId,
				);
				const alias = call?.type === "toolCall" ? toolCommandCallName(call) : undefined;
				if (alias !== undefined && exemptTools.includes(alias)) continue;
			}
			this.#consecutiveErrors++;
		}
		// Tool results are delivered as a batch. A later success in that batch
		// already broke the streak before the next provider request.
		if (this.#consecutiveErrors < threshold) return;
		const count = this.#consecutiveErrors;
		logger.warn("advisor review stopped after consecutive tool errors", { advisor: this.#host.name, count });
		this.#host.abort(new Error(`Advisor review stopped after ${count} consecutive tool errors`));
		this.reset();
	}
}
