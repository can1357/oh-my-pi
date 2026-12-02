/**
 * The composer's address: a draft that starts with a local agent's mention (`agent://<id>`, the
 * chip `@` completion inserts) is sent to that agent, not the viewed session. The mention leads
 * the draft; what follows it is the message.
 */
import type { TspTrayStatus } from "@oh-my-pi/pi-wire";

/** A draft's leading agent mention. */
export interface DraftAddress {
	/** The addressed agent's id. */
	readonly id: string;
	/** Where the message after the mention starts (the mention and the blanks after it end there). */
	readonly bodyFrom: number;
}

/** What the composer shows of an addressee (`omp.composer.to`). */
export interface Addressee {
	readonly status?: TspTrayStatus;
	/** `running · Edit dialog.css`; empty when nothing is known. */
	readonly doing: string;
}

/** A leading `agent://<id>` mention: a local id, not a mesh peer (`agent://<pid>[/<id>]`) or `all`. */
const LEADING_AGENT = /^\s*agent:\/\/([^\s/"'`()<>]+)(?=\s|$)\s*/;

/** The agent `text` is addressed to, if it starts with a local agent's mention. */
export function draftAddress(text: string): DraftAddress | undefined {
	const match = LEADING_AGENT.exec(text);
	const id = match?.[1]?.replace(/[.,;:!?]+$/, "");
	if (!match || !id || id === "all" || /^\d+$/.test(id)) return undefined;
	return { id, bodyFrom: match[0].length };
}

/** `text` addressed to agent `id`: its own address (if any) replaced by `id`'s mention. */
export function addressTo(text: string, id: string): string {
	const current = draftAddress(text);
	const body = current ? text.slice(current.bodyFrom) : text.trimStart();
	return `agent://${id} ${body}`;
}
