/**
 * A hashline session's switch to the `replace` edit grammar.
 *
 * Hashline is the default grammar, but some models cannot keep its line ranges straight and loop on
 * rejected edits. The edit tool records every hashline call's outcome on the conversation's tool
 * state; once the model keeps failing ({@link CONSECUTIVE_REJECTIONS} rejections in a row, or more
 * than a quarter of the last {@link WINDOW} calls), the conversation's edit tool takes `replace`
 * for the rest of the session (`resolveEditMode`).
 */
import type { ToolSession } from "../tools";
import { getToolConversationState } from "../tools/tool-state";

/** Rejected hashline calls in a row that switch the session to `replace`. */
const CONSECUTIVE_REJECTIONS = 3;
/** Latest hashline calls the rejected share is measured over, once there are that many. */
const WINDOW = 8;
/** Rejected share of the window above which the session switches. */
const WINDOW_REJECTED_SHARE = 0.25;

/**
 * Failed-edit `errorKind`s that count as a rejected hashline edit: a payload the engine could not
 * parse or place (unparseable or overlapping ops, tags it cannot match, unseen or out-of-range
 * lines, ambiguous range boundaries). Refusals the grammar does not cause (plan mode, I/O and write
 * failures, a missing or undecodable file, an edit that changes nothing) are not, and an approval
 * the user denies never reaches the engine.
 */
const REJECTION_KINDS: Record<string, true> = {
	parse: true,
	apply: true,
	no_match: true,
	stale_tag: true,
	unknown_tag: true,
	other_file_tag: true,
	missing_tag: true,
	header_only: true,
	unseen_lines: true,
	out_of_range: true,
	ambiguous_boundary: true,
};

/** Whether a failed edit's `errorKind` is a rejected hashline edit. */
export function isHashlineRejection(errorKind: string | undefined): boolean {
	return errorKind !== undefined && REJECTION_KINDS[errorKind] === true;
}

/** What switched a session to `replace`: `rejected` of its last `calls` hashline edits. */
export interface HashlineFallbackTrigger {
	readonly rejected: number;
	readonly calls: number;
	/** The rejections came in a row. */
	readonly consecutive: boolean;
}

/** One conversation's hashline edit outcomes, and whether they switched it to `replace`. */
export class HashlineFallback {
	#consecutive = 0;
	/** Outcomes of the latest calls, oldest first: `true` for a rejection. */
	readonly #recent: boolean[] = [];
	#engaged = false;

	/** Whether the conversation's edit tool switched to `replace`. */
	get engaged(): boolean {
		return this.#engaged;
	}

	/**
	 * Records one hashline edit's outcome. Returns the trigger when this rejection switches the
	 * session to `replace`; a success ends a run of rejections.
	 */
	record(rejected: boolean): HashlineFallbackTrigger | undefined {
		if (this.#engaged) return undefined;
		this.#consecutive = rejected ? this.#consecutive + 1 : 0;
		this.#recent.push(rejected);
		if (this.#recent.length > WINDOW) this.#recent.shift();
		if (!rejected) return undefined;
		let trigger: HashlineFallbackTrigger | undefined;
		if (this.#consecutive >= CONSECUTIVE_REJECTIONS) {
			trigger = { rejected: this.#consecutive, calls: this.#consecutive, consecutive: true };
		} else if (this.#recent.length === WINDOW) {
			const count = this.#recent.filter(Boolean).length;
			if (count / WINDOW > WINDOW_REJECTED_SHARE) trigger = { rejected: count, calls: WINDOW, consecutive: false };
		}
		this.#engaged = trigger !== undefined;
		return trigger;
	}
}

/** The conversation's record, created on first use. */
export function getHashlineFallback(session: ToolSession): HashlineFallback {
	const state = getToolConversationState(session);
	state.hashlineFallback ??= new HashlineFallback();
	return state.hashlineFallback;
}
