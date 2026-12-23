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
 * Whether two values hold the same data, and with `ordered` the same key order too. Unlike `Bun.deepEquals` it ignores
 * where a value that contains itself closes its cycle. `assumed` holds the pairs being compared: meeting one again
 * adds no difference.
 */
function sameData(a: unknown, b: unknown, ordered: boolean, assumed: Map<unknown, Set<unknown>> = new Map()): boolean {
	if (a === b) return true;
	const lists = Array.isArray(a) && Array.isArray(b);
	if (lists ? a.length !== b.length : !isRecord(a) || !isRecord(b)) return Bun.deepEquals(a, b);
	const partners = assumed.get(a);
	if (partners?.has(b)) return true;
	if (partners) partners.add(b);
	else assumed.set(a, new Set([b]));
	if (lists) return a.every((item, index) => sameData(item, b[index], ordered, assumed));
	const [left, right] = [a as Record<string, unknown>, b as Record<string, unknown>];
	const keys = definedKeys(left);
	const otherKeys = definedKeys(right);
	return (
		keys.length === otherKeys.length &&
		keys.every(
			(key, index) =>
				(ordered ? otherKeys[index] === key : Object.hasOwn(right, key)) &&
				sameData(left[key], right[key], ordered, assumed),
		)
	);
}

function definedKeys(record: Record<string, unknown>): string[] {
	return Object.keys(record).filter(key => record[key] !== undefined);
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
 * node out at the first place that needs it, be it the node's own or that of an alias.
 */
class DocumentEditor {
	readonly #doc: Document;
	/** The node each alias stands for. The name does not tell: a file may use one again further down. */
	readonly #targets = new Map<Alias, ValueNode>();
	/** The nodes some alias stands for. */
	readonly #aliased = new Set<ValueNode>();
	/**
	 * The mappings whose merges have to be written out. A merge of such a mapping has to be written out too, as it
	 * would supply the entries in another order, so finding one means another pass of `#finish`.
	 */
	readonly #inlined = new Set<Node>();
	/** Every anchor name in the file. */
	readonly #names = new Set<string>();
	/** The entries each merged mapping supplies. A mapping is merged as it was in the file, so they do not change. */
	readonly #supplied = new Map<YAMLMap, [key: string, pair: Pair][]>();
	/** Whether the document has an alias or a merge key. Only then does an edit also follow the key order of its target. */
	readonly shares: boolean;

	constructor(doc: Document) {
		this.#doc = doc;
		this.#resolveAliases(doc.contents);
		let shares = this.#targets.size > 0;
		visit(doc, {
			Pair: (_, pair) => {
				shares ||= this.#mergedMaps(pair) !== undefined;
				return shares ? visit.BREAK : undefined;
			},
		});
		this.shares = shares;
	}

	/** Make the document, which holds `base`, hold `target`. */
	apply(base: Record<string, unknown>, target: Record<string, unknown>): void {
		const root = this.#doc.contents ?? new YAMLMap(this.#doc.schema);
		if (!isMap(root)) throw new Error("the document is not a mapping");
		const edited = this.#editMap(root, base, target);
		let inlined: number;
		do {
			inlined = this.#inlined.size;
			this.#doc.contents = this.#finish(edited);
		} while (this.#inlined.size > inlined);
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

	/**
	 * The entries of `map`, with those its merges supply, as Bun lists them. A key that the mapping also has itself is
	 * in the list twice: read directly, it has the first position and the last value.
	 */
	#entriesOf(map: YAMLMap): [key: string, pair: Pair][] {
		const entries: [string, Pair][] = [];
		const present = new Set<string>();
		for (const pair of map.items) {
			const maps = this.#mergedMaps(pair);
			const added = maps ? [...this.#mergedEntries(maps)] : [[this.#keyOf(pair), pair] as const];
			for (const [key, entry] of added) {
				if (maps && present.has(key)) continue;
				present.add(key);
				entries.push([key, entry]);
			}
		}
		return entries;
	}

	/** The entries that a merge of `maps` supplies. Bun reads the list of each mapping backwards, and the first of a key wins. */
	#mergedEntries(maps: readonly YAMLMap[]): Map<string, Pair> {
		const entries = new Map<string, Pair>();
		for (const map of maps) {
			let supplied = this.#supplied.get(map);
			if (!supplied) this.#supplied.set(map, (supplied = this.#entriesOf(map).reverse()));
			for (const [key, pair] of supplied) if (!entries.has(key)) entries.set(key, pair);
		}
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
		const merged = this.#mergedEntries(map.items.flatMap(pair => this.#mergedMaps(pair) ?? []));
		let dropsMerged = false;
		for (const key of new Set([...Object.keys(before), ...Object.keys(target)])) {
			// A key may be named like a member of `Object.prototype`.
			const value = Object.hasOwn(target, key) ? target[key] : undefined;
			if (sameData(before[key], value, this.shares)) continue;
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
		if (this.shares) this.#order(map, target);
		return map;
	}

	/** Give the entries of `map` the key order of `target`, which has the same keys. */
	#order(map: YAMLMap, target: Record<string, unknown>): void {
		const keys = definedKeys(target);
		// An object lists integer keys first, wherever the file has them.
		const current = Object.keys(Object.fromEntries(this.#entriesOf(map)));
		if (keys.every((key, index) => key === current[index])) return;
		this.#inlineMerges(map);
		const positions = new Map(keys.map((key, index) => [key, index]));
		const position = (pair: Pair) => positions.get(this.#keyOf(pair)) ?? keys.length;
		map.items.sort((a, b) => position(a) - position(b));
	}

	/**
	 * Replace the merges of `map` with the entries they supply, without those that `target` does not have. The key
	 * order stays as Bun reads it, and the comments of a merge move to the entry that follows them.
	 */
	#inlineMerges(map: YAMLMap, target?: Record<string, unknown>): void {
		const own = Map.groupBy(
			map.items.filter(pair => !this.#mergedMaps(pair)),
			pair => this.#keyOf(pair),
		);
		const items = new Set<Pair>();
		const present = new Set<string>();
		let comments: string | undefined;
		let spaceBefore = false;
		const add = (pair: Pair): void => {
			if (items.has(pair)) return;
			items.add(pair);
			if (!comments && !spaceBefore) return;
			const source = this.#resolve(pair.key);
			const key = isScalar(source) || isMap(source) || isSeq(source) ? this.#copy(source) : this.#create(pair.key);
			if (isAlias(pair.key)) moveComments(pair.key, key);
			key.commentBefore = joinComments(comments, key.commentBefore);
			key.spaceBefore ||= spaceBefore;
			pair.key = key;
			comments = undefined;
			spaceBefore = false;
		};
		for (const item of map.items) {
			const maps = this.#mergedMaps(item);
			if (!maps) {
				present.add(this.#keyOf(item));
				add(item);
				continue;
			}
			const supplied: Pair[] = [];
			/** The merged entries whose comments go where they go. */
			const settled = new Set<Pair>();
			for (const [key, pair] of this.#mergedEntries(maps)) {
				if (target && !Object.hasOwn(target, key)) {
					settled.add(pair);
				} else if (!present.has(key)) {
					present.add(key);
					const outranking = own.get(key);
					if (!outranking) settled.add(pair);
					supplied.push(...(outranking ?? [new Pair(pair.key, pair.value)]));
				}
			}
			comments = joinComments(comments, commentsIn(item.key, settled), commentsIn(item.value, settled));
			if (isNode(item.key) && item.key.spaceBefore) spaceBefore = true;
			supplied.forEach(add);
		}
		map.items = [...items];
		// An empty mapping is written as `{}`, without its trailing comment.
		if (items.size === 0) map.commentBefore = joinComments(map.commentBefore, comments);
		else map.comment = joinComments(comments, map.comment);
	}

	/**
	 * The document to write out for the edited tree `root`, whose nodes may be shared or gone. Every place gets a copy
	 * of its node, so that what one place needs (the comments of an alias, an anchor) does not show in another.
	 */
	#finish(root: YAMLMap): Node {
		/** The copy that has the anchor of each node, which is the first one. */
		const written = new Map<Node, ValueNode>();
		const aliases: [Alias, ValueNode][] = [];
		const names = new Set(this.#names);
		const scope = new AnchorScope();

		/** An alias of `target` with the comments of `source`. */
		const refer = (source: Node, target: ValueNode): Alias => {
			const name = target.anchor ?? "";
			if (scope.get(name) !== target) {
				// Another block took the name in between.
				let suffix = 2;
				while (names.has(`${name}-${suffix}`)) suffix++;
				target.anchor = `${name}-${suffix}`;
				names.add(target.anchor);
				scope.rename(target);
			}
			const alias = new Alias(name);
			alias.commentBefore = source.commentBefore;
			alias.comment = source.comment;
			alias.spaceBefore = source.spaceBefore;
			aliases.push([alias, target]);
			return alias;
		};

		/** Bun rejects a merge of an enclosing mapping. */
		const mergesInlined = (map: YAMLMap): boolean =>
			map.items.some(pair =>
				this.#mergedMaps(pair)?.some(merged => {
					const around = written.get(merged);
					return (around && scope.isOpen(around)) || this.#inlined.has(merged);
				}),
			);

		const place = (node: Node): Node => {
			const source = isAlias(node) ? this.#targets.get(node) : (node as ValueNode);
			if (!source) return node;
			const first = written.get(source);
			if (first && (isAlias(node) || (this.#aliased.has(source) && !isScalar(source)))) return refer(node, first);
			const copy = this.#copy(source);
			copy.anchor = first ? undefined : source.anchor;
			if (!first) written.set(source, copy);
			if (isAlias(node)) moveComments(node, copy);
			scope.open(copy);
			if (isMap(copy)) {
				if (this.#inlined.has(source) || mergesInlined(copy)) {
					this.#inlined.add(source);
					this.#inlineMerges(copy);
				}
				for (const pair of copy.items) {
					if (isNode(pair.key)) pair.key = place(pair.key);
					if (isNode(pair.value)) pair.value = place(pair.value);
				}
			} else if (isSeq(copy)) {
				copy.items = copy.items.map(item => (isNode(item) ? place(item) : item));
			}
			scope.close(copy);
			return copy;
		};

		const contents = place(root);
		for (const [alias, { anchor }] of aliases) if (anchor) alias.source = anchor;
		return contents;
	}
}

function joinComments(...comments: (string | null | undefined)[]): string | undefined {
	return comments.filter(Boolean).join("\n") || undefined;
}

/** The comments written in `node`, except those in the entries `skipped`. */
function commentsIn(node: unknown, skipped: ReadonlySet<Pair>): string | undefined {
	if (!isNode(node)) return undefined;
	if (!isMap(node) && !isSeq(node)) return joinComments(node.commentBefore, node.comment);
	const inner = node.items.flatMap(item => {
		if (!isPair(item)) return commentsIn(item, skipped);
		return skipped.has(item) ? [] : [commentsIn(item.key, skipped), commentsIn(item.value, skipped)];
	});
	return joinComments(node.commentBefore, ...inner, node.comment);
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
	if (sameData(base, target, false)) return source;
	// Bun accepts a repeated key, `<<` among them.
	const doc = parseDocument(source, { uniqueKeys: false });
	const { indent, indentSeq } = detectBlockStyle(doc, source);
	const editor = new DocumentEditor(doc);
	editor.apply(base, target);
	// `lineWidth: 0` stops long scalars in untouched blocks from being folded.
	const text = doc.toString({ indent, indentSeq, lineWidth: 0 });
	const reparsed: unknown = YAML.parse(text);
	if (!sameData(isRecord(reparsed) ? reparsed : {}, target, editor.shares)) {
		throw new Error("edited document does not parse back to the settings");
	}
	return text;
}

/**
 * The text of the config file at `filePath` once its content `source` becomes `target`: only the
 * keys that changed are rewritten, and the rest of the file keeps its comments, quoting, blank
 * lines, key order, indentation and list style (an inline comment keeps one space before its `#`).
 * A list that changes is replaced whole. Returns `source` itself when `target` is what it already
 * holds, and a plain serialization of `target` when `source` is blank.
 *
 * An alias or merge key stays unless what it supplies changes. When the block it stands for is edited or
 * removed, the first alias left becomes that block as it was, with its comments. In a file that has either, the
 * edited blocks take the key order of `target`.
 *
 * The result is parsed back and compared with `target`. If the document cannot be edited or does
 * not round-trip (constructs the two YAML parsers read differently), the whole file is serialized
 * from `target`, losing its comments as it did before this existed.
 */
export function reconcileYamlConfig(filePath: string, source: string, target: Record<string, unknown>): string {
	if (source.trim() === "") return stringifyYamlConfig(target);
	try {
		return reconcile(source, target);
	} catch (error) {
		logger.warn("Settings: rewrote config without preserving its comments", {
			path: filePath,
			reason: String(error),
		});
	}
	return stringifyYamlConfig(target);
}
