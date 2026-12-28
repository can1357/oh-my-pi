/**
 * A draft is addressed by leading local agent mentions. A ` + ` between mentions
 * addresses one draft to all of them without confusing a mention in its message for a recipient.
 */
import { flattenRichText, type RichTextPart, type TspTrayStatus } from "@oh-my-pi/pi-wire";
import { trimTokenPunctuation } from "../../session/model-mention-syntax";
import type { PositionedAtom } from "./atom-doc";

/** A draft's leading agent address. */
export interface DraftAddress {
	/** Unique recipients, in draft order. */
	readonly ids: readonly string[];
	/** Where the message after the address and its trailing whitespace starts. */
	readonly bodyFrom: number;
}

/** What the composer shows of an addressee (`omp.composer.to`). */
export interface Addressee {
	readonly status?: TspTrayStatus;
	/** `running · Edit dialog.css`; empty when nothing is known. */
	readonly doing: string;
}

/** Local agent id, not a mesh peer (`agent://<pid>[/<id>]`) or a broadcast to `all`. */
const AGENT = /^agent:\/\/([^\s/"'`()<>]+)(?=\s|$)/;
const NEXT = /^\+\s+/;

/** Read the address in expanded text or in a displayed draft with positioned mention atoms. */
export function draftAddress(text: string, atoms: readonly PositionedAtom[] = []): DraftAddress | undefined {
	let from = text.length - text.trimStart().length;
	let atomIndex = 0;
	let bodyFrom = 0;
	const ids: string[] = [];
	while (from < text.length) {
		while (atoms[atomIndex] && atoms[atomIndex]!.from < from) atomIndex++;
		const atom = atoms[atomIndex];
		const fromAtom = atom?.from === from;
		const source = fromAtom ? (atom.data.type === "mention" ? atom.data.url : "") : text.slice(from);
		const mention = AGENT.exec(source);
		if (!mention) break;
		const id = trimTokenPunctuation(mention[1]!);
		if (!id || id === "all" || /^\d+$/.test(id)) break;
		const end = fromAtom ? atom.to : from + mention[0].length;
		if (!ids.includes(id)) ids.push(id);
		const tail = text.slice(end).trimStart();
		bodyFrom = text.length - tail.length;
		const next = end < bodyFrom && NEXT.exec(tail);
		if (!next) break;
		from = bodyFrom + next[0].length;
	}
	return ids.length ? { ids, bodyFrom } : undefined;
}

/** Build editable mention chips for the recipients, followed by space for the draft body. */
export function addressPrefix(ids: readonly string[], label?: (id: string) => string | undefined): RichTextPart[] {
	const parts: RichTextPart[] = [];
	for (const id of ids) {
		if (parts.length) parts.push(" + ");
		parts.push({ type: "mention", category: "chat", url: `agent://${id}`, agent: id, label: label?.(id) ?? id });
	}
	if (parts.length) parts.push(" ");
	return parts;
}

/** Strip the parsed address from the structured draft, preserving the body's atoms. */
export function stripAddress(rich: readonly RichTextPart[], length: number): readonly RichTextPart[] | undefined {
	for (const [index, part] of rich.entries()) {
		if (typeof part === "string") {
			const text = index === 0 ? part.trimStart() : part;
			if (length <= text.length) return flattenRichText([text.slice(length), ...rich.slice(index + 1)]);
			length -= text.length;
		} else if (part.type === "mention" && length >= part.url.length) {
			length -= part.url.length;
		} else {
			return length === 0 ? rich.slice(index) : undefined;
		}
	}
	return undefined;
}
