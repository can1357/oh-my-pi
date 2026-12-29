export interface RichTextPixelSize {
	readonly w: number;
	readonly h: number;
}

export type RichTextAtom =
	| {
			readonly type: "secret";
			readonly id: string;
			readonly n?: number;
			readonly ephemeral?: boolean;
			readonly ref?: string;
	  }
	| {
			readonly type: "image";
			readonly n: number;
			/** Session-scoped wire reference number (`$$IMG<ref>$$`), assigned at submission. */
			readonly ref?: number;
			readonly dims?: RichTextPixelSize;
			readonly blob?: string;
			readonly link?: string;
	  }
	| {
			readonly type: "video";
			readonly n: number;
			/** Session-scoped wire reference number (`$$VID<ref>$$`), assigned at submission. */
			readonly ref?: number;
			readonly dims?: RichTextPixelSize;
			readonly blob?: string;
			readonly link?: string;
	  }
	| {
			readonly type: "audio";
			readonly n: number;
			/** Session-scoped wire reference number (`$$AUD<ref>$$`), assigned at submission. */
			readonly ref?: number;
			readonly duration?: number;
			/** Normalized 0–1 amplitude peaks for waveform rendering in composer chips and hovercards. */
			readonly waveform?: readonly number[];
			readonly link?: string;
	  }
	| {
			readonly type: "paste";
			readonly n: number;
			/** Session-scoped wire reference number (`$$ATT<ref>$$`), assigned at submission for wrapped attachments. */
			readonly ref?: number;
			readonly content: RichText;
			readonly wrapped?: boolean;
	  }
	| { readonly type: "model"; readonly selector: string; readonly agent?: string; readonly name: string }
	| { readonly type: "skill"; readonly name: string; readonly path?: string }
	| {
			readonly type: "mention";
			readonly url: string;
			readonly category: string;
			readonly label: string;
			readonly fallbackLabel?: string;
			readonly agent?: string;
			/** What a click opens in place of `url`: the `tern://omp` link a session mention was pasted as. */
			readonly link?: string;
	  };

export type RichTextNode = { readonly type: "md"; readonly data: string } | RichTextAtom;
export type RichTextPart = string | RichTextNode;
export type RichText = RichTextPart | readonly RichText[];

export function isRichTextNode(part: RichTextPart): part is RichTextNode {
	return typeof part !== "string";
}

export function isRichTextAtom(part: RichTextPart): part is RichTextAtom {
	return isRichTextNode(part) && part.type !== "md";
}

function isList(input: RichText): input is readonly RichText[] {
	return Array.isArray(input);
}

/** Flatten list nesting without expanding paste atoms. */
export function flattenRichText(input: RichText): readonly RichTextPart[] {
	const parts: RichTextPart[] = [];
	function append(value: RichText): void {
		if (isList(value)) {
			for (const part of value) append(part);
		} else if (typeof value !== "string") {
			parts.push(value);
		} else if (value) {
			const last = parts[parts.length - 1];
			if (typeof last === "string") parts[parts.length - 1] = last + value;
			else parts.push(value);
		}
	}
	append(input);
	return parts;
}
