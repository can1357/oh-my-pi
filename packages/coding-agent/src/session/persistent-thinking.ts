import type { Context, DeveloperMessage, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { isPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { prompt } from "@oh-my-pi/pi-utils";
import persistentTemplate from "../prompts/system/persistent-thinking.md" with { type: "text" };

// Codex's bundled Persistent budget. Only the model-visible deadline renews.
const DEFAULT_BUDGET = { budgetSeconds: 86_400, refreshIntervalSeconds: 43_200 };

interface Control {
	after: number;
	role: Message["role"];
	timestamp: number;
	active: boolean;
	deadline?: number;
	message: DeveloperMessage;
}

function matchesAnchor(control: Control, messages: Message[]): boolean {
	const source = messages[control.after - 1];
	return source?.role === control.role && source.timestamp === control.timestamp;
}

/** Projects turn-local instructions onto main-loop requests, never onto the saved transcript or utility calls. */
export class PersistentThinking {
	readonly #controls: Control[] = [];
	#sessionId?: string;
	#startedAt?: number;
	#renewedAt?: number;

	constructor(private readonly options: { root: boolean; deadline?: number }) {}

	/** Keep earlier control bytes in place for encrypted reasoning replay; reissue the mode after compaction. */
	transform(
		context: Context,
		model: Model,
		request: SimpleStreamOptions,
		runStartedAt?: number,
		now?: number,
	): Context {
		const controls = this.#controls;
		const active = request.reasoning === Effort.Persistent && !request.disableReasoning && !request.forceReasoningOff;
		if (!active && !controls.length) return context;
		if (this.#sessionId !== request.sessionId) {
			this.#sessionId = request.sessionId;
			this.#startedAt = undefined;
			controls.length = 0;
		}
		if (!getSupportedEfforts(model).includes(Effort.Persistent)) {
			controls.length = 0;
			return context;
		}

		const messages = context.messages;
		let after = messages.length;
		while (after && isPerCallContextMessage(messages[after - 1])) after--;
		const anchor = messages[after - 1];
		if (!anchor) return context;
		for (const control of controls) {
			if (control.after > after || !matchesAnchor(control, messages)) {
				controls.length = 0;
				break;
			}
		}
		const last = controls.at(-1);
		if (!active && !last) return context;

		now ??= Date.now();
		const start = runStartedAt ?? this.#startedAt ?? now;
		const newTurn = start !== this.#startedAt;
		if (newTurn) {
			this.#startedAt = start;
			this.#renewedAt = undefined;
		}
		let deadline: number | undefined;
		if (active && this.options.root) {
			const { budgetSeconds, refreshIntervalSeconds } = model.persistentTurnBudget ?? DEFAULT_BUDGET;
			if (refreshIntervalSeconds && now - (this.#renewedAt ?? start) >= refreshIntervalSeconds * 1000) {
				this.#renewedAt = now;
			}
			deadline = Math.min((this.#renewedAt ?? start) + budgetSeconds * 1000, this.options.deadline ?? Infinity);
		}
		const changed = active !== last?.active;
		const budgetChanged = active && (newTurn || deadline !== last?.deadline);
		const clockDue = active && last && after > last.after && now - last.message.timestamp >= 1000;
		if (changed || budgetChanged || clockDue) {
			const content = prompt
				.render(persistentTemplate, {
					active,
					changed,
					now: new Date(now).toISOString(),
					deadline: deadline !== undefined && budgetChanged ? new Date(deadline).toISOString() : undefined,
				})
				.trim();
			controls.push({
				after,
				role: anchor.role,
				timestamp: anchor.timestamp,
				active,
				deadline,
				message: { role: "developer", content, synthetic: true, timestamp: now },
			});
		}

		return { ...context, messages: this.#project(messages, messages.length, controls.length) };
	}

	/** Native compaction replays only controls inside the cut, without advancing the main loop's clock. */
	replayPrefix(messages: Message[], cut: number, model: Model): Message[] {
		let count = 0;
		if (this.#controls.length && getSupportedEfforts(model).includes(Effort.Persistent)) {
			for (const control of this.#controls) {
				if (control.after >= cut) break;
				if (!matchesAnchor(control, messages)) return messages.slice(0, cut);
				count++;
			}
		}
		return count ? this.#project(messages, cut, count) : messages.slice(0, cut);
	}

	#project(messages: Message[], end: number, count: number): Message[] {
		const projected: Message[] = [];
		let index = 0;
		for (let i = 0; i < count; i++) {
			const control = this.#controls[i]!;
			while (index < control.after) projected.push(messages[index++]!);
			projected.push(control.message);
		}
		while (index < end) projected.push(messages[index++]!);
		return projected;
	}
}
