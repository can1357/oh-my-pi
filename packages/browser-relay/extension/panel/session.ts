/**
 * The conversation the side panel shows. Two implementations share it: `sessions/collab.ts` joins a running
 * interactive omp as a collab guest, `sessions/rpc.ts` drives a worker-owned `omp --mode rpc` through the native
 * host. The UI renders only this interface and never knows which one it has.
 */
import type { GuestSnapshot } from "@oh-my-pi/collab-web/src/lib/client";
import type { CollabUiResponseValue, ImageContent } from "@oh-my-pi/pi-wire";
import type {
	ConfiguredThinkingLevel,
	ModelPickerResult,
} from "../../../coding-agent/src/modes/rpc/wire/rpc-wire.generated";
import type { PanelEvent, PanelRequestMap, PanelRequestOp, PanelResult } from "../messages";

/** The panel's connection to the service worker (`panel/worker-client.ts`); rpc sessions talk through it. */
export interface PanelWorker {
	request<Op extends PanelRequestOp>(op: Op, fields: PanelRequestMap[Op][0]): Promise<PanelResult<Op>>;
	/** Every worker event; returns an unsubscribe. */
	onEvent(listener: (event: PanelEvent) => void): () => void;
}

/** The transcript-facing part of collab-web's guest snapshot; rpc sessions produce the same shape. */
export type PanelSnapshot = PanelTranscript & {
	/** The session's thinking selector, when the host lets the panel change it (rpc sessions). */
	thinking?: PanelThinking;
};

/** The session's thinking selector. */
export interface PanelThinking {
	/** Active selector: `auto` while auto mode picks the effort per turn. */
	level: ConfiguredThinkingLevel;
	/** Selectors the model accepts, in omp's order (`off`, `auto`, then efforts); empty when it does not reason. */
	levels: readonly ConfiguredThinkingLevel[];
}

type PanelTranscript = Pick<
	GuestSnapshot,
	| "phase"
	| "endedReason"
	| "header"
	| "entries"
	| "state"
	| "stream"
	| "streamDone"
	| "activeTools"
	| "working"
	| "loopActive"
	| "awaitingWork"
	| "readOnly"
	| "uiRequest"
	| "notices"
	| "agents"
	| "progress"
	| "lifecycle"
>;

/** A model the session can switch to. */
export interface PanelModel {
	provider: string;
	id: string;
	name: string;
}

/** A queued message {@link PanelSession.abort} took back, as the host had queued it. */
export interface QueuedDraft {
	text: string;
	images: readonly ImageContent[];
}

export interface PanelSession {
	readonly kind: "collab" | "rpc";
	/** Collab instance id or rpc session key; stable for the session's life. */
	readonly id: string;
	/** Display name: session name, else cwd basename. */
	readonly title: string;
	/** `useSyncExternalStore` pair: snapshots are immutable and change identity on every update. */
	subscribe(listener: () => void): () => void;
	getSnapshot(): PanelSnapshot;
	/** Send a user prompt. A running turn takes it as steering, or once it finishes with `followUp` (omp's Ctrl+Enter). */
	prompt(text: string, images: readonly ImageContent[], options?: { followUp?: boolean }): void;
	/** omp's `.`/`c` continue shortcut: resume the agent, interrupting a running turn first. Failures become notices. */
	resume(): void;
	/** omp's empty Enter: interrupt a running turn that has queued input and continue it with that input. */
	deliverQueue(): void;
	/**
	 * Stop the running turn, as omp's Esc: queued messages come back, oldest first, instead of running later. Resolves
	 * once the host acknowledged, rejects when it can't reach the host. A collab host keeps its queue (it may hold the
	 * host's own messages), so collab sessions resolve with none.
	 */
	abort(): Promise<readonly QueuedDraft[]>;
	/** Answer the pending `uiRequest`; `undefined` cancels it. */
	answer(reqId: number, value: CollabUiResponseValue): void;
	/**
	 * Models the session can switch to, fetched once and shared by every caller; a failed fetch is retried on the next
	 * call. Absent when the host doesn't allow switching (collab guests).
	 */
	listModels?(): Promise<readonly PanelModel[]>;
	/**
	 * omp's session model picker rows for `query` (blank browses; `@` lists quick roles), ordered and ranked as the TUI
	 * picker shows them. Absent when the host doesn't allow switching.
	 */
	pickModels?(query: string): Promise<ModelPickerResult>;
	/** Switch model; `thinkingLevel` runs it at that level, `role` records a quick-role pick. */
	setModel?(model: PanelModel, options?: { thinkingLevel?: ConfiguredThinkingLevel; role?: string }): Promise<void>;
	/** Set the thinking selector; absent when the host doesn't allow it. */
	setThinkingLevel?(level: ConfiguredThinkingLevel): Promise<void>;
	/** Compact the context now; absent when the host doesn't allow it (collab guests). */
	compact?(): Promise<void>;
	/**
	 * Stop showing the session without ending it: drop listeners and connections this object holds. The panel calls it
	 * when switching to another session or unmounting; the session keeps running and can be reopened.
	 */
	detach(): void;
	/** End the session. A collab host keeps running (the guest leaves); an rpc session's process is stopped. */
	close(): void;
}

/** How long {@link replyAfter} waits for the answer before giving up. */
const REPLY_TIMEOUT_MS = 300_000;

/**
 * Resolves with the text of the reply to a prompt sent after entry `from`, once that turn has ended. It follows
 * `loopActive`, not `working`: a run that then waits for background work stays open, and its later turns answer that work.
 */
export function replyAfter(session: Pick<PanelSession, "getSnapshot" | "subscribe">, from: number): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	let sawWork = false;
	const finish = (settle: () => void): void => {
		clearTimeout(timer);
		unsubscribe();
		settle();
	};
	const check = (): void => {
		const snapshot = session.getSnapshot();
		if (snapshot.phase === "ended")
			return finish(() => reject(new Error(snapshot.endedReason ?? "The session ended")));
		if (snapshot.loopActive) {
			sawWork = true;
			return;
		}
		if (!sawWork) return;
		let text = "";
		for (const entry of snapshot.entries.slice(from)) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const message = entry.message;
			if (message.stopReason === "error" || message.stopReason === "aborted")
				return finish(() => reject(new Error(message.errorMessage ?? "The turn was stopped")));
			for (const block of message.content)
				if (block.type === "text" && block.text.trim() !== "") text = block.text;
		}
		// The turn's entries can land a beat after `loopActive` clears; wait for them.
		if (text !== "") finish(() => resolve(text));
	};
	const timer = setTimeout(() => finish(() => reject(new Error("omp did not answer in time"))), REPLY_TIMEOUT_MS);
	const unsubscribe = session.subscribe(check);
	return promise;
}
