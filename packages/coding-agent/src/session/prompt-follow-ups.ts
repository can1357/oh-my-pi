import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AudioContent, ImageContent, TextContent, VideoDataContent } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { PromptFollowUp } from "./agent-session-types";

/** A queue item prepared before its owning turn is allowed to dispatch. */
export interface PreparedFollowUp {
	modelText: string;
	rawText: string;
	richText?: readonly RichTextPart[];
	content: (TextContent | ImageContent | AudioContent | VideoDataContent)[];
	images?: readonly ImageContent[];
	audios?: readonly AudioContent[];
	videos?: readonly VideoDataContent[];
	attachments: readonly AgentMessage[];
}

/**
 * Follow-ups that must run after one prompt, in order (`PromptOptions.followUps`).
 *
 * They stay off the queue until their prompt reaches the agent: its run goes live, it lands
 * on a queue, or a local command finishes handling it. Until then no drain or other run can
 * deliver them ahead of it, and a prompt that never gets there hands them back with itself.
 */
export class PromptFollowUps {
	readonly #drafts: readonly PromptFollowUp[];
	readonly #enqueue: (items: readonly PreparedFollowUp[]) => void;
	#prepared: PreparedFollowUp[] | undefined;
	#state: "held" | "released" | "handedBack" = "held";

	constructor(drafts: readonly PromptFollowUp[], enqueue: (items: readonly PreparedFollowUp[]) => void) {
		this.#drafts = drafts;
		this.#enqueue = enqueue;
	}

	/** Authorize references and normalize attachments before the synchronous queue release. */
	async prepare(prepare: (draft: PromptFollowUp) => Promise<PreparedFollowUp>): Promise<void> {
		const prepared: PreparedFollowUp[] = [];
		for (const draft of this.#drafts) prepared.push(await prepare(draft));
		this.#prepared = prepared;
	}

	/** The prompt reached the agent: queue the follow-ups behind it. */
	release(): void {
		if (this.#state !== "held") return;
		if (!this.#prepared) throw new Error("Follow-ups were released before preparation");
		this.#state = "released";
		this.#enqueue(this.#prepared);
	}

	/** True until the follow-ups are released or handed back. */
	get held(): boolean {
		return this.#state === "held";
	}

	/** The prompt never reached the agent: return the follow-ups, once; `[]` after release or a prior hand-back. */
	handBack(): PromptFollowUp[] {
		if (this.#state !== "held") return [];
		this.#state = "handedBack";
		return [...this.#drafts];
	}
}
