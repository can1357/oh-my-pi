import { prompt } from "@oh-my-pi/pi-utils";
import codexHandoffTemplate from "./prompts/codex-handoff.md" with { type: "text" };
import type { LiveServerEvent } from "./protocol";

interface Turn {
	id?: string;
	role?: "user" | "assistant";
	text: string;
	final: boolean;
}

export interface CapturedCodexTurn {
	/** True once the target has received an authoritative turn.done. */
	readonly final: boolean;
	request(): string | undefined;
	/** Stop retaining the captured dialogue for late transcript updates. */
	release(): void;
}

/** Reconstruction from Codex turn frames only; display transcripts can repeat the same speech. */
export class CodexTurnHistory {
	readonly #undelegated: Turn[] = [];
	/** Null entries retain retired IDs without retaining their transcript text. */
	readonly #byId = new Map<string, Turn | null>();
	#hasDelegated = false;

	#turn(id?: string): Turn | null {
		if (id !== undefined) {
			const existing = this.#byId.get(id);
			if (existing !== undefined) return existing;
		}
		const turn: Turn = { id, text: "", final: false };
		this.#undelegated.push(turn);
		if (id !== undefined) this.#byId.set(id, turn);
		return turn;
	}

	observe(event: LiveServerEvent): void {
		switch (event.type) {
			case "turn.created": {
				const turn = this.#turn(event.turn.id);
				if (turn && !turn.role) {
					turn.role = event.turn.role;
					turn.text = event.turn.transcript + turn.text;
				}
				break;
			}
			case "turn.delta": {
				const turn = this.#turn(event.turnId);
				if (turn && !turn.final) turn.text += event.delta;
				break;
			}
			case "turn.done": {
				const turn = this.#turn(event.turn.id);
				if (!turn) break;
				turn.role = event.turn.role;
				turn.text = event.turn.transcript;
				turn.final = true;
				break;
			}
		}
	}

	capture(turnId?: string): CapturedCodexTurn {
		// Reserving an unseen ID here fences off any unrelated speech that arrives during the wait.
		const candidate =
			turnId === undefined ? this.#undelegated.findLast(turn => turn.role === "user") : this.#turn(turnId);
		const end = candidate ? this.#undelegated.indexOf(candidate) : -1;
		// Claim the prefix now, not when dispatched: overlapping handoffs own disjoint dialogue.
		const captured = end < 0 ? [] : this.#undelegated.splice(0, end + 1);
		const target = captured.at(-1);
		const includeLeadingAssistant = !this.#hasDelegated;
		if (target) this.#hasDelegated = true;
		return {
			get final() {
				return target?.final ?? false;
			},
			request() {
				// An explicit user_bidi_turn_id also identifies a draft when only its deltas arrived.
				if (!target || target.role === "assistant" || !target.text.trim()) return undefined;
				const prior: string[] = [];
				// Leading assistant turns after a handoff are acknowledgements or spoken work results.
				let includeAssistant = includeLeadingAssistant;
				for (const turn of captured) {
					if (turn === target) break;
					const { role, text } = turn;
					if (role === "user") includeAssistant = true;
					if (!role || !text.trim() || !includeAssistant) continue;
					prior.push(`${role === "user" ? "User" : "Assistant"}: ${text.trim()}`);
				}
				const dialogue = prior.join("\n");
				return dialogue ? prompt.render(codexHandoffTemplate, { dialogue, request: target.text }) : target.text;
			},
			release: () => {
				for (const turn of captured) {
					if (turn.id !== undefined) this.#byId.set(turn.id, null);
				}
			},
		};
	}
}
