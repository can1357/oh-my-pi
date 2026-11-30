import {
	type Document,
	isAlias,
	isMap,
	isPair,
	isScalar,
	isSeq,
	parseDocument,
	type Pair,
	Scalar,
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

	// A change the text splice cannot express (an array, a flow mapping, a value that spans lines): rewrite those
	// nodes through the document API, keeping every other node's comments and quoting.
	if (!isMap(doc.contents)) return stringifyYamlConfig(next);
	reconcileMap(doc, doc.contents, before, next);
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
			// An empty value, a tagged value or a block scalar has a range that the text cannot be spliced into.
			const [start, end] = node.range;
			const text = inlineText(value);
			if (text === undefined || node.tag !== undefined || end <= start) return false;
			if (/[\r\n]/.test(source.slice(start, end))) return false;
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
	// New keys go after the last pair, so that pair must be a single-line plain value that is kept.
	const last = map.items[map.items.length - 1];
	const lastKey = isScalar(last.key) ? String(last.key.value) : undefined;
	const anchor = anchorOf(last);
	if (lastKey === undefined || after[lastKey] === undefined || anchor === undefined) return false;
	// A keep-chomped block scalar owns the blank lines after it, which the insertion would land in front of.
	if (hasBlockScalar(last.value)) return false;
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

/** Rewrites the nodes of `map` that differ from `before` so that it reads back as `after`, keeping the rest. */
function reconcileMap(
	doc: Document,
	map: YAMLMap,
	before: Record<string, unknown>,
	after: Record<string, unknown>,
): void {
	for (const key of Object.keys(before)) {
		if (after[key] !== undefined) continue;
		const index = map.items.findIndex(pair => keyIs(pair, key));
		if (index !== -1) map.items.splice(index, 1);
	}
	for (const key of liveKeys(after)) {
		if (sameValue(before[key], after[key])) continue;
		const pair = map.items.find(candidate => keyIs(candidate, key));
		if (!pair) {
			map.add(doc.createPair(key, after[key]));
			continue;
		}
		const node = pair.value;
		if (isMap(node) && isRecord(before[key]) && isRecord(after[key])) {
			reconcileMap(doc, node, before[key], after[key]);
		} else if (isScalar(node) && (typeof after[key] !== "object" || after[key] === null)) {
			// Keep the node so its trailing comment stays with the key; an explicit tag would outlive the value.
			node.value = after[key];
			node.tag = undefined;
		} else {
			pair.value = doc.createNode(after[key]);
		}
	}
	// Written pairs follow the order of `after`, which is the order the settings layer reads them in.
	const position = new Map(liveKeys(after).map((key, index) => [key, index]));
	map.items.sort((a, b) => (position.get(keyName(a)) ?? 0) - (position.get(keyName(b)) ?? 0));
}

function keyName(pair: Pair): string {
	return isScalar(pair.key) ? String(pair.key.value) : "";
}

/** Whether the pair's key reads as `key`: YAML may store a numeric key, which the settings object names by string. */
function keyIs(pair: Pair, key: string): boolean {
	return keyName(pair) === key;
}

/**
 * Equal as the settings layer reads them: same keys and values, in the same order, since the order of some records
 * (model variants, prompt templates) is their precedence. A key whose value is undefined is absent. Cycles, which
 * aliases can make, compare as equal once they are entered on both sides.
 */
function sameValue(a: unknown, b: unknown, seen = new Map<object, object>()): boolean {
	if (isRecord(a) && isRecord(b)) {
		if (seen.get(a) === b) return true;
		seen.set(a, b);
		const keysA = liveKeys(a);
		const keysB = liveKeys(b);
		return (
			keysA.length === keysB.length && keysA.every((key, i) => key === keysB[i] && sameValue(a[key], b[key], seen))
		);
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		if (seen.get(a) === b) return true;
		seen.set(a, b);
		return a.length === b.length && a.every((item, i) => sameValue(item, b[i], seen));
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
/** Whether a block scalar (| or >) is in the node: its text runs past its last line, so a splice cannot end at it. */
function hasBlockScalar(node: unknown): boolean {
	if (isScalar(node)) return node.type === Scalar.BLOCK_LITERAL || node.type === Scalar.BLOCK_FOLDED;
	if (isMap(node) || isSeq(node)) {
		return node.items.some(item =>
			isPair(item) ? hasBlockScalar(item.key) || hasBlockScalar(item.value) : hasBlockScalar(item),
		);
	}
	return false;
}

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
