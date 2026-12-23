import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { stringifyYamlConfig } from "@oh-my-pi/pi-utils/yaml-config";
import { YAML } from "bun";
import {
	Alias,
	type Document,
	isAlias,
	isMap,
	isNode,
	isPair,
	isScalar,
	isSeq,
	type Node,
	Pair,
	parseDocument,
	Scalar,
	visit,
	YAMLMap,
	YAMLSeq,
} from "yaml";

interface BlockStyle {
	/** Spaces per nesting level. */
	indent: number;
	/** Whether a block list is indented under its key (`key:\n  - a`) rather than level with it (`key:\n- a`). */
	indentSeq: boolean;
}

/**
 * The block style `source` uses, read from the first nested mapping and the first block list under
 * a key, so that re-emitting untouched blocks reproduces them. A file that mixes styles is
 * rewritten in the first one found.
 */
function detectBlockStyle(doc: Document.Parsed, source: string): BlockStyle {
	const column = (offset: number) => offset - (source.lastIndexOf("\n", offset - 1) + 1);
	let indent: number | undefined;
	let indentSeq: boolean | undefined;
	visit(doc, {
		Pair(_, { key, value }) {
			const keyOffset = isScalar(key) ? key.range?.[0] : undefined;
			if (keyOffset !== undefined) {
				if (indent === undefined && isMap(value) && !value.flow) {
					const childKey = value.items[0]?.key;
					const childOffset = isScalar(childKey) ? childKey.range?.[0] : undefined;
					const step = childOffset === undefined ? 0 : column(childOffset) - column(keyOffset);
					if (step > 0) indent = step;
				}
				if (indentSeq === undefined && isSeq(value) && !value.flow && value.range) {
					indentSeq = column(value.range[0]) > column(keyOffset);
				}
			}
			return indent !== undefined && indentSeq !== undefined ? visit.BREAK : undefined;
		},
	});
	return { indent: indent ?? 2, indentSeq: indentSeq ?? true };
}

/** A node that holds a value itself, so that an alias can stand for it. */
type ValueNode = Scalar | YAMLMap | YAMLSeq;

/**
 * Whether two values hold the same data. Unlike `Bun.deepEquals` it ignores where a value that contains itself
 * closes its cycle. `assumed` holds the pairs being compared: meeting one again adds no difference.
 */
function sameData(a: unknown, b: unknown, assumed: Map<unknown, Set<unknown>> = new Map()): boolean {
	if (a === b) return true;
	const lists = Array.isArray(a) && Array.isArray(b);
	if (lists ? a.length !== b.length : !isRecord(a) || !isRecord(b)) return Bun.deepEquals(a, b);
	const partners = assumed.get(a);
	if (partners?.has(b)) return true;
	if (partners) partners.add(b);
	else assumed.set(a, new Set([b]));
	if (lists) return a.every((item, index) => sameData(item, b[index], assumed));
	const [left, right] = [a as Record<string, unknown>, b as Record<string, unknown>];
	for (const key in left) if (!sameData(left[key], right[key], assumed)) return false;
	for (const key in right) if (!Object.hasOwn(left, key) && right[key] !== undefined) return false;
	return true;
}

/**
 * What anchor names stand for while a document is walked in order. As Bun reads a name used more than once, it is the
 * last block that ended, or while there is none, the innermost one around the alias.
 */
class AnchorScope {
	readonly #closed = new Map<string, ValueNode>();
	readonly #open: ValueNode[] = [];

	open(node: ValueNode): void {
		this.#open.push(node);
	}

	close(node: ValueNode): void {
		this.#open.pop();
		if (node.anchor) this.#closed.set(node.anchor, node);
	}

	/** Note the new name of `node`, which nothing else has. */
	rename(node: ValueNode): void {
		if (node.anchor) this.#closed.set(node.anchor, node);
	}

	get(name: string): ValueNode | undefined {
		return this.#closed.get(name) ?? this.#open.findLast(node => node.anchor === name);
	}

	isOpen(node: ValueNode): boolean {
		return this.#open.includes(node);
	}
}

/**
 * Edits a document without changing any node of it: an edited mapping is a copy, and what it does not change is
 * shared with the original. An alias therefore still stands for the original node, and `#finish` writes that
 * node out at the first alias left to it when it is no longer in the document.
 */
class DocumentEditor {
	readonly #doc: Document;
	/** The node each alias stands for. The name does not tell: a file may use one again further down. */
	readonly #targets = new Map<Alias, ValueNode>();
	/** The nodes some alias stands for. */
	readonly #aliased = new Set<ValueNode>();
	/** Every anchor name in use. */
	readonly #names = new Set<string>();

	constructor(doc: Document) {
		this.#doc = doc;
		this.#resolveAliases(doc.contents);
	}

	/** Make the document, which holds `base`, hold `target`. */
	apply(base: Record<string, unknown>, target: Record<string, unknown>): void {
		const root = this.#doc.contents ?? new YAMLMap(this.#doc.schema);
		if (!isMap(root)) throw new Error("the document is not a mapping");
		this.#doc.contents = this.#finish(this.#editMap(root, base, target));
	}

	/** Find what the aliases under `node` stand for. */
	#resolveAliases(node: unknown, scope = new AnchorScope()): void {
		if (isAlias(node)) {
			const target = scope.get(node.source);
			if (!target) return;
			this.#targets.set(node, target);
			this.#aliased.add(target);
			return;
		}
		if (!isScalar(node) && !isMap(node) && !isSeq(node)) return;
		if (node.anchor) this.#names.add(node.anchor);
		scope.open(node);
		if (!isScalar(node)) {
			for (const item of node.items) {
				if (isPair(item)) {
					this.#resolveAliases(item.key, scope);
					this.#resolveAliases(item.value, scope);
				} else {
					this.#resolveAliases(item, scope);
				}
			}
		}
		scope.close(node);
	}

	#resolve(node: unknown): unknown {
		return isAlias(node) ? this.#targets.get(node) : node;
	}

	/** The name Bun gives the key of `pair`: it reads `1:` as the string "1". */
	#keyOf(pair: Pair): string {
		const key = this.#resolve(pair.key);
		return String(isScalar(key) ? key.value : isNode(key) ? key.toJS(this.#doc) : key);
	}

	/** The mappings `pair` merges into the one it is in, or `undefined` when it is an ordinary entry. */
	#mergedMaps(pair: Pair): YAMLMap[] | undefined {
		if (this.#keyOf(pair) !== "<<") return undefined;
		const value = this.#resolve(pair.value);
		if (isMap(value)) return [value];
		return isSeq(value) ? value.items.map(item => this.#resolve(item)).filter(item => isMap(item)) : undefined;
	}

	/** The entries that `maps` supply, where the first one of a key wins. */
	#collectEntries(maps: readonly YAMLMap[]): Map<string, Pair> {
		const entries = new Map<string, Pair>();
		const seen = new Set<YAMLMap>();
		const collect = (map: YAMLMap): void => {
			if (seen.has(map)) return;
			seen.add(map);
			const merges: YAMLMap[] = [];
			const own = new Map<string, Pair>();
			for (const pair of map.items) {
				const merged = this.#mergedMaps(pair);
				if (merged) merges.push(...merged);
				else own.set(this.#keyOf(pair), pair);
			}
			for (const [key, pair] of own) if (!entries.has(key)) entries.set(key, pair);
			merges.forEach(collect);
		};
		maps.forEach(collect);
		return entries;
	}

	#create(value: unknown): Node {
		const node = this.#doc.createNode(value);
		this.#resolveAliases(node);
		return node;
	}

	/** A copy of `node` holding the same children, without an anchor that aliases of `node` need. */
	#copy<T extends ValueNode>(node: T): T;
	#copy(node: ValueNode): ValueNode {
		const anchor = this.#aliased.has(node) ? undefined : node.anchor;
		if (isScalar(node)) return Object.assign(new Scalar(node.value), node, { anchor });
		if (isSeq(node)) {
			return Object.assign(new YAMLSeq(this.#doc.schema), node, { anchor, items: [...node.items] });
		}
		const items = node.items.map(pair => new Pair(pair.key, pair.value));
		return Object.assign(new YAMLMap(this.#doc.schema), node, { anchor, items });
	}

	/** `node`, which holds `before`, edited to hold `value`: only the entries that differ are replaced. */
	#edit(node: unknown, before: unknown, value: unknown): Node {
		const source = this.#resolve(node);
		let edited: Node;
		if (isMap(source) && isRecord(before) && isRecord(value)) {
			edited = this.#editMap(source, before, value);
		} else if (isScalar(node) && (typeof value !== "object" || value === null)) {
			edited = this.#copy(node);
			edited.value = value;
		} else {
			edited = this.#create(value);
		}
		if (isAlias(node)) moveComments(node, edited);
		return edited;
	}

	#editMap(source: YAMLMap, before: Record<string, unknown>, target: Record<string, unknown>): YAMLMap {
		const map = this.#copy(source);
		const merged = this.#collectEntries(map.items.flatMap(pair => this.#mergedMaps(pair) ?? []));
		let dropsMerged = false;
		for (const key of new Set([...Object.keys(before), ...Object.keys(target)])) {
			// A key may be named like a member of `Object.prototype`.
			const value = Object.hasOwn(target, key) ? target[key] : undefined;
			if (sameData(before[key], value)) continue;
			const isOwn = (pair: Pair) => this.#keyOf(pair) === key && !this.#mergedMaps(pair);
			const own = map.items.findLast(isOwn);
			if (value === undefined) {
				map.items = map.items.filter(pair => !isOwn(pair));
				dropsMerged ||= merged.has(key);
			} else if (own) {
				own.value = this.#edit(own.value, before[key], value);
			} else {
				// An entry of the mapping itself outranks the one a merge supplies.
				map.items.push(new Pair(this.#create(key), this.#edit(merged.get(key)?.value, before[key], value)));
			}
		}
		if (dropsMerged) this.#inlineMerges(map, target);
		return map;
	}

	/** Replace the merges of `map` with the entries they supply, without those that `target` does not have. */
	#inlineMerges(map: YAMLMap, target?: Record<string, unknown>): void {
		const present = new Set(map.items.filter(pair => !this.#mergedMaps(pair)).map(pair => this.#keyOf(pair)));
		map.items = map.items.flatMap(merge => {
			const maps = this.#mergedMaps(merge);
			if (!maps) return [merge];
			const pairs: Pair[] = [];
			for (const [key, pair] of this.#collectEntries(maps)) {
				if (present.has(key) || (target && !Object.hasOwn(target, key))) continue;
				present.add(key);
				pairs.push(new Pair(pair.key, pair.value));
			}
			const [first] = pairs;
			if (first && isNode(merge.key)) {
				const key = this.#create(this.#keyOf(first));
				key.commentBefore = merge.key.commentBefore;
				key.spaceBefore = merge.key.spaceBefore;
				if (isNode(merge.value)) {
					key.commentBefore = joinComments(key.commentBefore, merge.value.commentBefore, merge.value.comment);
				}
				first.key = key;
			}
			return pairs;
		});
	}

	/** Turn the edited tree `root`, whose nodes may be shared or gone, into one that can be written out. */
	#finish(root: YAMLMap): Node {
		const placed = new Set<Node>();
		const scope = new AnchorScope();

		const place = (node: Node): Node => {
			if (isAlias(node)) {
				const target = this.#targets.get(node);
				if (!target) return node;
				if (!placed.has(target)) {
					moveComments(node, target);
					return place(target);
				}
				const name = target.anchor;
				if (name && scope.get(name) !== target) {
					// Another block took the name in between.
					let suffix = 2;
					while (this.#names.has(`${name}-${suffix}`)) suffix++;
					target.anchor = `${name}-${suffix}`;
					this.#names.add(target.anchor);
					scope.rename(target);
				}
				return node;
			}
			let current = node as ValueNode;
			if (placed.has(current)) {
				if (current.anchor && !isScalar(current)) {
					const alias = new Alias(current.anchor);
					this.#targets.set(alias, current);
					return place(alias);
				}
				current = this.#copy(current);
			}
			placed.add(current);
			scope.open(current);
			if (isMap(current)) {
				// Bun rejects a merge of an enclosing mapping.
				if (current.items.some(pair => this.#mergedMaps(pair)?.some(map => scope.isOpen(map))))
					this.#inlineMerges(current);
				for (const pair of current.items) {
					if (isNode(pair.key)) pair.key = place(pair.key);
					if (isNode(pair.value)) pair.value = place(pair.value);
				}
			} else if (isSeq(current)) {
				current.items = current.items.map(item => (isNode(item) ? place(item) : item));
			}
			scope.close(current);
			return current;
		};

		const contents = place(root);
		for (const [alias, { anchor }] of this.#targets) if (anchor) alias.source = anchor;
		return contents;
	}
}

function joinComments(...comments: (string | null | undefined)[]): string | undefined {
	return comments.filter(Boolean).join("\n") || undefined;
}

/** Put the comments written beside `alias` on `node`, which takes its place. */
function moveComments(alias: Alias, node: Node): void {
	node.spaceBefore = alias.spaceBefore;
	if ((isMap(node) || isSeq(node)) && !node.flow) {
		node.commentBefore = joinComments(node.commentBefore, alias.commentBefore, alias.comment);
	} else {
		node.commentBefore = joinComments(node.commentBefore, alias.commentBefore);
		node.comment = alias.comment ?? node.comment;
	}
}

function reconcile(source: string, target: Record<string, unknown>): string {
	const parsed: unknown = YAML.parse(source);
	const base = isRecord(parsed) ? parsed : {};
	if (sameData(base, target)) return source;
	// Bun accepts a repeated key, `<<` among them.
	const doc = parseDocument(source, { uniqueKeys: false });
	const { indent, indentSeq } = detectBlockStyle(doc, source);
	new DocumentEditor(doc).apply(base, target);
	// `lineWidth: 0` stops long scalars in untouched blocks from being folded.
	return doc.toString({ indent, indentSeq, lineWidth: 0 });
}

/**
 * The text of the config file at `filePath` once its content `source` becomes `target`: only the
 * keys that changed are rewritten, and the rest of the file keeps its comments, quoting, blank
 * lines, key order, indentation and list style (an inline comment keeps one space before its `#`).
 * A list that changes is replaced whole. Returns `source` itself when `target` is what it already
 * holds, and a plain serialization of `target` when `source` is blank.
 *
 * An alias or merge key stays unless what it supplies changes. When the block it stands for is edited or
 * removed, the first alias left becomes that block as it was, with its comments.
 *
 * The result is parsed back and compared with `target`. If the document cannot be edited or does
 * not round-trip (constructs the two YAML parsers read differently), the whole file is serialized
 * from `target`, losing its comments as it did before this existed.
 */
export function reconcileYamlConfig(filePath: string, source: string, target: Record<string, unknown>): string {
	if (source.trim() === "") return stringifyYamlConfig(target);
	let reason: string;
	try {
		const text = reconcile(source, target);
		const reparsed: unknown = YAML.parse(text);
		if (sameData(isRecord(reparsed) ? reparsed : {}, target)) return text;
		reason = "edited document does not parse back to the settings";
	} catch (error) {
		reason = String(error);
	}
	logger.warn("Settings: rewrote config without preserving its comments", { path: filePath, reason });
	return stringifyYamlConfig(target);
}
