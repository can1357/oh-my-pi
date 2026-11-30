import {
	type Document,
	isAlias,
	isMap,
	isScalar,
	parseDocument,
	type Pair,
	stringify,
	visit,
	type YAMLMap,
} from "yaml";
import { isRecord, stringifyYamlConfig } from "@oh-my-pi/pi-utils";

interface Edit {
	start: number;
	end: number;
	text: string;
}

/**
 * Returns `source` with its values changed to `next`. Only the text of the changed values, added keys and removed
 * keys is edited, so comments, quoting, blank lines and the trailing newline survive. Text that is empty or does not
 * parse as a mapping is written in full, and so is a file with anchors or aliases, where one edit can change a value
 * read through another node.
 */
export function reconcileYamlConfig(source: string, next: Record<string, unknown>): string {
	if (source.trim() === "") return stringifyYamlConfig(next);
	const doc = parseDocument(source);
	if (doc.errors.length > 0) return stringifyYamlConfig(next);
	const before: unknown = doc.toJS() ?? {};
	if (!isRecord(before)) return stringifyYamlConfig(next);
	if (sameValue(before, next)) return source;
	if (hasAnchorsOrAliases(doc)) return stringifyYamlConfig(next);

	const edits: Edit[] = [];
	if (isMap(doc.contents) && spliceMap(source, doc.contents, before, next, edits)) return applyEdits(source, edits);

	// A change the text splice cannot express (an array, a flow mapping, a value that spans lines): let the
	// document API rewrite that part, keeping every other node's comments and quoting.
	reconcileValue(doc, [], before, next);
	return doc.toString({ lineWidth: 0 });
}

/** Text edits that turn the block mapping `map` from `before` into `after`; false when a change needs the document API. */
function spliceMap(
	source: string,
	map: YAMLMap,
	before: Record<string, unknown>,
	after: Record<string, unknown>,
	edits: Edit[],
): boolean {
	// A mapping emptied by removals would be written as a bare null key, which reads back differently.
	if (map.flow || map.items.length === 0 || !keyOrderKept(before, after)) return false;
	if (liveKeys(after).length === 0) return false;
	const first = map.items[0];
	if (!isScalar(first.key)) return false;
	const column = columnOf(source, first.key.range?.[0] ?? 0);

	const seen = new Set<string>();
	for (const pair of map.items) {
		if (!isScalar(pair.key)) return false;
		const key = String(pair.key.value);
		seen.add(key);
		const value = after[key];
		if (value === undefined) {
			edits.push(removePairLines(source, pair));
			continue;
		}
		if (sameValue(before[key], value)) continue;
		const node = pair.value;
		if (isScalar(node) && node.range) {
			// An empty value or a block scalar has a range that does not end on its own line: rewrite it another way.
			const [start, end] = node.range;
			const text = inlineText(value);
			if (text === undefined || end <= start || /[\r\n]/.test(source.slice(start, end))) return false;
			edits.push({ start, end, text });
			continue;
		}
		if (isMap(node) && isRecord(value) && isRecord(before[key])) {
			if (!spliceMap(source, node, before[key], value, edits)) return false;
			continue;
		}
		return false;
	}

	const added = liveKeys(after).filter(key => !seen.has(key));
	if (added.length === 0) return true;
	// New keys go after the last pair, so that pair must be a plain value that is kept.
	const last = map.items[map.items.length - 1];
	const lastKey = isScalar(last.key) ? String(last.key.value) : undefined;
	const anchor = anchorOf(last);
	if (lastKey === undefined || after[lastKey] === undefined || anchor === undefined) return false;
	const lines: string[] = [];
	const pad = " ".repeat(column);
	for (const key of added) {
		for (const line of stringify({ [key]: after[key] }, { lineWidth: 0 })
			.trimEnd()
			.split("\n")) {
			lines.push(pad + line);
		}
	}
	const lineEnd = source.indexOf("\n", contentEnd(source, anchor));
	const at = lineEnd === -1 ? source.length : lineEnd;
	// An edit inside the last pair (a removed nested key, say) would cover the insertion point.
	if (edits.some(edit => edit.end > at || (edit.start === at && edit.end === at))) return false;
	edits.push({ start: at, end: at, text: `\n${lines.join("\n")}` });
	return true;
}

/**
 * Equal as the settings layer reads them: same keys and values, in the same order, since the order of some records
 * (model variants, prompt templates) is their precedence.
 */
function sameValue(a: unknown, b: unknown): boolean {
	if (isRecord(a) && isRecord(b)) {
		const keysA = Object.keys(a);
		const keysB = Object.keys(b);
		return keysA.length === keysB.length && keysA.every((key, i) => key === keysB[i] && sameValue(a[key], b[key]));
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
	}
	return Bun.deepEquals(a, b);
}

function liveKeys(record: Record<string, unknown>): string[] {
	return Object.keys(record).filter(key => record[key] !== undefined);
}

/** Whether `after` keeps `before`'s keys in their order, with new keys last: the only order a text edit writes. */
function keyOrderKept(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
	const surviving = liveKeys(before).filter(key => after[key] !== undefined);
	const added = liveKeys(after).filter(key => !Object.hasOwn(before, key));
	const expected = [...surviving, ...added];
	const kept = liveKeys(after);
	return kept.length === expected.length && kept.every((key, i) => key === expected[i]);
}

function hasAnchorsOrAliases(doc: Document): boolean {
	let found = false;
	visit(doc, {
		Node(_key, node) {
			if (isAlias(node) || (node as { anchor?: string }).anchor !== undefined) {
				found = true;
				return visit.BREAK;
			}
		},
	});
	return found;
}

/** Offset where the pair's text ends: its value, or its key when the value is empty. */
function anchorOf(pair: Pair): number | undefined {
	if (pair.value === null || pair.value === undefined) return isScalar(pair.key) ? pair.key.range?.[1] : undefined;
	return endOf(pair.value);
}

/** The offset where a parsed node's text ends, if the parser recorded its range. */
function endOf(node: unknown): number | undefined {
	return (node as { range?: number[] } | null | undefined)?.range?.[1];
}

/** The text of a scalar value on one line, or undefined when the value needs the document API. */
function inlineText(value: unknown): string | undefined {
	if (value !== null && typeof value === "object") return undefined;
	const text = stringify(value, { lineWidth: 0 }).trimEnd();
	return text.includes("\n") ? undefined : text;
}

function removePairLines(source: string, pair: Pair): Edit {
	const keyRange = isScalar(pair.key) ? pair.key.range : undefined;
	const start = keyRange ? source.lastIndexOf("\n", keyRange[0] - 1) + 1 : 0;
	const valueEnd = endOf(pair.value) ?? keyRange?.[1] ?? start;
	const lineEnd = source.indexOf("\n", contentEnd(source, valueEnd));
	return { start, end: lineEnd === -1 ? source.length : lineEnd + 1, text: "" };
}

/** `offset` moved back over the whitespace before it: a collection's range can run on past its last newline. */
function contentEnd(source: string, offset: number): number {
	let end = offset;
	while (end > 0 && /\s/.test(source[end - 1] ?? "")) end--;
	return end;
}

function columnOf(source: string, offset: number): number {
	return offset - (source.lastIndexOf("\n", offset - 1) + 1);
}

function applyEdits(source: string, edits: Edit[]): string {
	let text = source;
	for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
		text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
	}
	return text;
}

function reconcileValue(doc: Document, path: string[], before: unknown, after: unknown): void {
	if (sameValue(before, after)) return;
	if (isRecord(before) && isRecord(after) && keyOrderKept(before, after)) {
		for (const key of Object.keys(before)) {
			if (after[key] === undefined) doc.deleteIn([...path, key]);
		}
		for (const key of liveKeys(after)) {
			reconcileValue(doc, [...path, key], before[key], after[key]);
		}
		return;
	}
	const node = doc.getIn(path, true);
	if (isScalar(node) && (typeof after !== "object" || after === null)) {
		// Keep the node so its trailing comment and quoting style stay with the key.
		node.value = after;
		return;
	}
	doc.setIn(path, after);
}
