import { prompt } from "@oh-my-pi/pi-utils";
import codexHandoffTemplate from "./prompts/codex-handoff.md" with { type: "text" };
import type { LiveServerEvent } from "./protocol";

const RECENT_TURNS = 12;
const PRIOR_TURN_CHARS = 1_000;

interface Turn {
	id?: string;
	role?: "user" | "assistant";
	text: string;
	final: boolean;
	captures: number;
}

export interface CapturedCodexTurn {
	/** True once the target has received an authoritative turn.done. */
	readonly final: boolean;
	request(): string | undefined;
	/** Stop retaining the target for late updates outside the history window. */
	release(): void;
}

/** Reconstruction from Codex turn frames only; display transcripts can repeat the same speech. */
export class CodexTurnHistory {
	readonly #recent: Turn[] = [];
	readonly #byId = new Map<string, Turn>();

	#turn(id?: string): Turn {
		if (id !== undefined) {
			const existing = this.#byId.get(id);
			if (existing) return existing;
		}
		const turn: Turn = { id, text: "", final: false, captures: 0 };
		if (this.#recent.length === RECENT_TURNS) {
			const oldest = this.#recent.shift()!;
			if (oldest.id !== undefined && !oldest.captures) this.#byId.delete(oldest.id);
		}
		this.#recent.push(turn);
		if (id !== undefined) this.#byId.set(id, turn);
		return turn;
	}

	observe(event: LiveServerEvent): void {
		switch (event.type) {
			case "turn.created": {
				const turn = this.#turn(event.turn.id);
				if (!turn.role) {
					turn.role = event.turn.role;
					turn.text = event.turn.transcript + turn.text;
				}
				break;
			}
			case "turn.delta": {
				const turn = this.#turn(event.turnId);
				if (!turn.final) turn.text += event.delta;
				break;
			}
			case "turn.done": {
				const turn = this.#turn(event.turn.id);
				turn.role = event.turn.role;
				turn.text = event.turn.transcript;
				turn.final = true;
				break;
			}
		}
	}

	capture(turnId?: string): CapturedCodexTurn {
		// Reserving an unseen ID here fences off any unrelated speech that arrives during the wait.
		const target = turnId === undefined ? this.#recent.findLast(turn => turn.role === "user") : this.#turn(turnId);
		const prior: string[] = [];
		const end = target ? this.#recent.indexOf(target) : -1;
		for (let i = 0; i < end; i++) {
			const { role, text } = this.#recent[i]!;
			if (!role || !text.trim()) continue;
			const snippet = text.length > PRIOR_TURN_CHARS ? `${text.slice(0, PRIOR_TURN_CHARS)}…` : text;
			prior.push(`${role === "user" ? "User" : "Assistant"}: ${snippet.trim()}`);
		}
		const dialogue = prior.join("\n");
		if (target) target.captures++;
		let released = false;
		return {
			get final() {
				return target?.final ?? false;
			},
			request() {
				// An explicit user_bidi_turn_id also identifies a draft when only its deltas arrived.
				if (!target || target.role === "assistant" || !target.text.trim()) return undefined;
				return dialogue ? prompt.render(codexHandoffTemplate, { dialogue, request: target.text }) : target.text;
			},
			release: () => {
				if (!target || released) return;
				released = true;
				target.captures--;
				if (target.id !== undefined && !target.captures && !this.#recent.includes(target))
					this.#byId.delete(target.id);
			},
		};
	}
}
