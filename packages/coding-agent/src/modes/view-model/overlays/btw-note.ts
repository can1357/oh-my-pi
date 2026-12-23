import type { TspMenuEntry } from "@oh-my-pi/pi-wire";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import { type BtwHistoryRecord } from "../../../session/btw-history-model";
import { type BtwInjectState } from "./btw-inject";

/** What a press on a note asks of its controller; also the ids of its menu entries. */
export type BtwNoteAction =
	| "btw-focus"
	| "btw-blur"
	| "btw-expand"
	| "btw-reply"
	| "btw-fold"
	| "btw-copy"
	| "btw-copy-conversation"
	| "btw-inject"
	| "btw-steer"
	| "btw-branch"
	| "btw-stop"
	| "btw-history";

/** The controller behind a note: its menu, its `<inject>` blocks, and what its presses do. */
export interface BtwNoteHost {
	/** Right-click (and a phone's long-press) entries for the note's topic as it stands. */
	menu(record: BtwHistoryRecord, folded: boolean): readonly TspMenuEntry[];
	/** How turn `turnIndex`'s `<inject>` block shows apart from its prose; undefined: as plain text. */
	injectState(record: BtwHistoryRecord, turnIndex: number): BtwInjectState | undefined;
	/** Whether the topic's drafted `<inject>` steer can be sent to the main session now. */
	canInject?(record: BtwHistoryRecord): boolean;
	/** Key hint for sending the topic's drafted `<inject>` steer (e.g. `Alt+I`). */
	injectKey?(): string;
	/** Whether "Steer with this" can send the topic's conversation to the main session now. */
	canSteer(record: BtwHistoryRecord): boolean;
	/** A click on the note's head, its folded line or its tools, or a chosen menu entry. */
	run(record: BtwHistoryRecord, action: BtwNoteAction): void;
	/** Names the secrets the topic's text holds placeholders of; without it they show unnamed. */
	readonly obfuscator?: () => SecretObfuscator | undefined;
}
