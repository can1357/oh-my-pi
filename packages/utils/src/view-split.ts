/** One ordered piece of split output: printed text, or a view shown in place of the text it matched. */
export type ViewSplitPart<V> = { kind: "text"; text: string } | { kind: "view"; view: V };

/**
 * Split `output` around its views, in order: each view's `text` is searched
 * from the end of the previous match, unmatched entries are skipped, and
 * blank text between views is dropped (newlines bordering a view trimmed).
 * Shared so the terminal and web eval renderers place views identically.
 */
export function splitAroundViews<V>(
	output: string,
	views: readonly { readonly text: string; readonly view: V }[] | undefined,
): ViewSplitPart<V>[] {
	const parts: ViewSplitPart<V>[] = [];
	const pushText = (chunk: string, trimStart: boolean, trimEnd: boolean): void => {
		let text = chunk;
		if (trimStart) text = text.replace(/^\n+/, "");
		if (trimEnd) text = text.replace(/\n+$/, "");
		if (text.trim().length > 0) parts.push({ kind: "text", text });
	};
	let cursor = 0;
	for (const entry of views ?? []) {
		if (!entry.text) continue;
		const at = output.indexOf(entry.text, cursor);
		if (at < 0) continue;
		pushText(output.slice(cursor, at), cursor > 0, true);
		parts.push({ kind: "view", view: entry.view });
		cursor = at + entry.text.length;
	}
	pushText(output.slice(cursor), cursor > 0, cursor > 0);
	return parts;
}
