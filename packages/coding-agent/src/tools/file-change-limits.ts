import { isRecord } from "@oh-my-pi/pi-utils";

/** Maximum number of file-change cards per tool result. */
export const MAX_CHANGE_CARDS = 32;

/** Maximum total UTF-8 bytes of diff and write text per result. */
export const MAX_CHANGE_TEXT_BYTES = 256 * 1024;

/** Whether the tool reports its file changes as edit and write previews. */
export function reportsFileChanges(toolName: string): boolean {
	return toolName === "bash" || toolName === "eval";
}

/**
 * The card and byte budget of one result, admitted card by card. The Codex patch and script previews admit
 * through it, so their accounting is written once. Admitted diffs are joined by a newline when `separator` is 1,
 * as the edit tool's details join them.
 */
export class FileChangeBudget {
	#cards = 0;
	#bytes = 0;

	/** Whether the card cap is reached, so no further card is admitted. */
	get full(): boolean {
		return this.#cards >= MAX_CHANGE_CARDS;
	}

	/**
	 * Whether a card whose diff is at least `minLength` UTF-16 units long can still be admitted. UTF-8 is never
	 * shorter than UTF-16 units, so a `false` is final without encoding the text.
	 */
	mayFit(minLength: number, separator = 0): boolean {
		return !this.full && minLength <= MAX_CHANGE_TEXT_BYTES - this.#bytes - separator;
	}

	/** Admit one card whose diff is `text`, or refuse it and record nothing. */
	admit(text: string, separator = 0): boolean {
		if (!this.mayFit(text.length, separator)) return false;
		const bytes = this.#bytes + separator + Buffer.byteLength(text);
		if (bytes > MAX_CHANGE_TEXT_BYTES) return false;
		this.#bytes = bytes;
		this.#cards++;
		return true;
	}
}

/** Release oversized previews from a freshly loaded result, keeping the omitted file count. */
export function boundLoadedFileChanges(toolName: string, details: unknown): void {
	if (!reportsFileChanges(toolName) || !isRecord(details) || !Array.isArray(details.changes)) return;
	const changes: unknown[] = details.changes;
	let kept = 0;
	let bytes = 0;
	const limit = Math.min(changes.length, MAX_CHANGE_CARDS);
	for (; kept < limit; kept++) {
		const change = changes[kept];
		if (!isRecord(change)) continue;
		const text =
			change.tool === "write" && isRecord(change.args)
				? change.args.content
				: change.tool === "edit" && isRecord(change.inner)
					? change.inner.diff
					: undefined;
		if (typeof text !== "string") continue;
		// Skip encoding work if even the UTF-16 length exceeds the remaining UTF-8 budget.
		if (text.length > MAX_CHANGE_TEXT_BYTES - bytes) break;
		bytes += Buffer.byteLength(text);
		if (bytes > MAX_CHANGE_TEXT_BYTES) break;
	}
	if (kept === changes.length) return;
	let omitted = typeof details.changesOmitted === "number" ? details.changesOmitted : 0;
	for (let index = kept; index < changes.length; index++) {
		const change = changes[index];
		if (!isRecord(change) || !isRecord(change.args)) continue;
		if (change.tool === "write") omitted++;
		if (change.tool === "edit") omitted += isRecord(change.inner) && typeof change.inner.move === "string" ? 2 : 1;
	}
	changes.length = kept;
	if (omitted > 0) details.changesOmitted = omitted;
}
