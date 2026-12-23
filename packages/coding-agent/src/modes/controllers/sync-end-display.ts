/**
 * `advisor.syncEnd` TUI display state owned by {@link EventController}:
 *  - Working-row phase labels (`Writing reply…`, `Reviewing reply…`, `Revising reply…`),
 *    outranking wait labels while a hold is active and clearing when a tool intent or run end takes over.
 *  - Folded rows of drafts that a rewrite replaced, keyed by draft timestamp, so a rewrite
 *    that never completes turns the folded row back into the visible reply in place.
 */
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { SyncEndPhase, SyncEndUpdate } from "../../session/sync-end-gate";
import type { TranscriptBlock } from "../../ui/shell";
import type { AssistantView } from "../types";

/** The working row's label while `advisor.syncEnd` holds a reply: written, reviewed, or rewritten. */
const SYNC_END_LABELS: Record<SyncEndPhase, string> = {
	writing: "Writing reply…",
	reviewing: "Reviewing reply…",
	revising: "Revising reply…",
};

export interface SyncEndDisplayHost {
	isViewingMain(): boolean;
	isAborting(): boolean;
	hasWaitPhase(): boolean;
	syncEndPhase(): SyncEndPhase | undefined;
	setWorkingMessage(message?: string): void;
	ensureWorkingRow(): void;
	restoreWaitLabel(): void;
	runSerialized(task: () => Promise<void>): Promise<void>;
	presentReplacedDraft(draft: AssistantMessage): AssistantView;
}

export class SyncEndDisplay {
	readonly #host: SyncEndDisplayHost;
	/**
	 * The {@link SYNC_END_LABELS} label on the working row, until the phase ends, a tool intent takes the
	 * row, or the run ends. It outranks wait labels: an `advisor.syncEnd` hold names its own review,
	 * and a backlog wait parked beside it shows once the phase ends.
	 */
	#label: string | undefined;
	/**
	 * Folded rows of drafts rewrites replaced, by draft timestamp (its identity from stream start on):
	 * drawn live or by a transcript rebuild during the rewrite. A rewrite that never completes replays
	 * the draft's events, and they show it in that row.
	 */
	readonly #foldedDrafts = new Map<number, AssistantView>();
	/** A folded draft shown as written again: the draft's replayed events finish this row instead of a new one. */
	#restoredDraft: AssistantView | undefined;

	constructor(host: SyncEndDisplayHost) {
		this.#host = host;
	}

	/** Current sync-end working-row label, if any. */
	get label(): string | undefined {
		return this.#label;
	}

	/** Active label if the session is not aborting; undefined otherwise. */
	get activeLabel(): string | undefined {
		return this.#label !== undefined && !this.#host.isAborting() ? this.#label : undefined;
	}

	/** Clear the working-row label when a tool intent takes over the row. */
	clearLabel(): void {
		this.#label = undefined;
	}

	/** Put a sync-end label on the working row, or (undefined) give the row its wait or default label back. */
	#setLabel(label: string | undefined): void {
		if (label === this.#label) return;
		const labelled = this.#label !== undefined;
		this.#label = label;
		if (label !== undefined) this.#host.setWorkingMessage(label);
		else if (labelled && this.#host.hasWaitPhase()) this.#host.restoreWaitLabel();
		else if (labelled) this.#host.setWorkingMessage();
	}

	/**
	 * `advisor.syncEnd` changed what the main session holds: the working row names the phase,
	 * and a draft a rewrite replaced draws folded ahead of the advisor note that follows it.
	 */
	onUpdate(update: SyncEndUpdate): void {
		// The working row and transcript show the viewed session; the gate is the main session's.
		if (!this.#host.isViewingMain()) return;
		this.#setLabel(update.phase ? SYNC_END_LABELS[update.phase] : undefined);
		const draft = update.replacedDraft;
		if (!draft) return;
		void this.#host
			.runSerialized(async () => {
				if (!this.#host.isViewingMain()) return;
				const view = this.#host.presentReplacedDraft(draft);
				this.noteFoldedDraft(draft, view);
			})
			.catch(err => logger.warn("replaced draft presentation failed", { error: String(err) }));
	}

	/** Re-sync the label after a focus switch: it belongs only to main's view. */
	retargetView(viewingMain: boolean): void {
		const phase = viewingMain ? this.#host.syncEndPhase() : undefined;
		this.#label = phase ? SYNC_END_LABELS[phase] : undefined;
	}

	/** Restore the working row with the sync-end label when active; returns true if handled. */
	restoreWorkingRow(): boolean {
		const label = this.activeLabel;
		if (label === undefined) return false;
		this.#host.ensureWorkingRow();
		this.#host.setWorkingMessage(label);
		return true;
	}

	/** The transcript drew `draft`, a draft a rewrite replaced, folded as `view` (live, or rebuilt during the rewrite). */
	noteFoldedDraft(draft: AssistantMessage, view: AssistantView): void {
		this.#foldedDrafts.set(draft.timestamp, view);
	}

	/**
	 * If `message` is a replayed draft whose rewrite never completed, unfold its existing row
	 * and mark it as restored so replayed deltas skip rebuilding it.
	 */
	claimRestoredDraft(message: AssistantMessage): AssistantView | undefined {
		const restored = this.#foldedDrafts.get(message.timestamp);
		if (!restored) return undefined;
		this.#foldedDrafts.delete(message.timestamp);
		restored.replacedDraft.set(false);
		this.#restoredDraft = restored;
		return restored;
	}

	/** Whether `streaming` is a restored draft whose replayed deltas are already drawn. */
	isRestoredStream(streaming: AssistantView | undefined): boolean {
		return this.#restoredDraft !== undefined && streaming === this.#restoredDraft;
	}

	/** Clear the restored-draft marker once its replayed `message_end` arrives. */
	finishRestoredStream(streaming: AssistantView | undefined): void {
		if (this.isRestoredStream(streaming)) this.#restoredDraft = undefined;
	}

	/** Snapshot folded drafts outside `transientBlocks` for parked-anchor preservation across view focus. */
	parkFoldedDrafts(transientBlocks: ReadonlySet<TranscriptBlock>): Map<number, AssistantView> {
		const foldedDrafts = new Map<number, AssistantView>();
		for (const [timestamp, view] of this.#foldedDrafts) {
			if (!transientBlocks.has(view.block)) foldedDrafts.set(timestamp, view);
		}
		return foldedDrafts;
	}

	/** Re-adopt folded drafts preserved in parked anchors. */
	restoreFoldedDrafts(foldedDrafts: ReadonlyMap<number, AssistantView>): void {
		for (const [timestamp, view] of foldedDrafts) this.#foldedDrafts.set(timestamp, view);
	}

	/** Clear draft tracking on transcript reset. */
	clearDrafts(): void {
		this.#foldedDrafts.clear();
		this.#restoredDraft = undefined;
	}

	/** Clear both working-row label and draft tracking when a run ends. */
	endRun(): void {
		this.#label = undefined;
		this.clearDrafts();
	}
}
