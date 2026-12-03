import type { AgentMessage, AgentTurnEndContext } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { SettingsToolCallLoopGuard } from "../session/settings-tool-call-loop-guard";
import { renderToolCallLoopRedirect } from "../session/tool-call-loop-redirect";

/** Capabilities the advisor loop guard borrows from its agent. */
export interface AdvisorLoopGuardHost {
	settings: Settings;
	/** Advisor name, for log attribution only. */
	name: string;
	/** The advisor agent's live context array. */
	liveMessages(): AgentMessage[];
	/** Appends to the advisor agent's live context. */
	appendMessage(message: AgentMessage): void;
	/** Stops the current advisor update after it ignores one corrective. */
	abort(reason: Error): void;
}

/**
 * Bounds repeated identical tool calls inside an advisor's own `Agent` loop.
 *
 * Advisors drive a private loop that never passes through the primary session's
 * `LoopGuards`, so a model reissuing one failing call had no bound at all:
 * `AdvisorRuntime` counts whole-turn provider failures, which a turn that
 * *succeeds* while burning dozens of identical failing tool calls never trips.
 * Reuses the primary's `model.toolCallLoopGuard.*` settings and corrective so
 * one knob governs both loops (issue #9491).
 */
export class AdvisorLoopGuard {
	readonly #host: AdvisorLoopGuardHost;
	// Switching the guard off also forgets an issued corrective.
	readonly #guard = new SettingsToolCallLoopGuard(() => {
		this.#redirectIssued = false;
		this.#warnedCycle = undefined;
	});
	#redirectIssued = false;
	#warnedCycle: string | undefined;

	constructor(host: AdvisorLoopGuardHost) {
		this.#host = host;
	}

	/** Clear detector and escalation state at an advisor update/context boundary. */
	reset(): void {
		this.#guard.reset();
		this.#redirectIssued = false;
		this.#warnedCycle = undefined;
	}
	/** Records one completed advisor turn and injects a redirect when calls repeat. */
	recordTurn(messages: AgentMessage[], context: AgentTurnEndContext | undefined): void {
		const detection = this.#guard.recordTurnWithCycles(this.#host.settings, context);
		if (!detection) return;
		const cycle = detection.kind === "tool_call_cycle";
		const loopDetails = cycle
			? { period: detection.period }
			: { toolName: detection.toolName, count: detection.count };
		const warned = cycle ? this.#warnedCycle === detection.fingerprints : this.#redirectIssued;
		if (warned) {
			logger.warn("advisor ignored tool-call loop redirect; aborting update", {
				advisor: this.#host.name,
				...loopDetails,
			});
			const target = cycle ? "a tool-call cycle" : detection.toolName;
			this.#host.abort(new Error(`Advisor repeated ${target} after a loop redirect`));
			this.reset();
			return;
		}
		logger.warn("advisor tool-call loop detected", {
			advisor: this.#host.name,
			...loopDetails,
		});
		// Re-arm after the corrective. A cycle corrective preserves the existing streak counters.
		if (cycle) {
			this.#warnedCycle = detection.fingerprints;
			this.#guard.resetCycles();
		} else {
			this.#redirectIssued = true;
			this.#guard.reset();
		}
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
}
