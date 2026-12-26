import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { stringifyYamlConfig } from "@oh-my-pi/pi-utils/yaml-config";
import { YAML } from "bun";
import { type Document, isMap, isScalar, isSeq, parseDocument, visit } from "yaml";

export const CONFIG_SCHEMA_URL =
	"https://raw.githubusercontent.com/can1357/oh-my-pi/main/packages/coding-agent/src/config/config-schema.json";

/**
 * Text of a config file written from scratch, headed by the comment that points editors at its schema.
 * The blank line makes it the document's comment: right above a key, it would go when that key does.
 */
export function serializeNewYamlConfig(target: Record<string, unknown>): string {
	return `# yaml-language-server: $schema=${CONFIG_SCHEMA_URL}\n\n${stringifyYamlConfig(target)}`;
}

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

/**
 * Edit the document so it holds `target`, replacing only the leaves whose value differs from `base`
 * (the same file as plain data). Untouched nodes are never rebuilt, so they keep their comments,
 * quoting and blank lines. A node that is an alias, or holds a list, is replaced as a whole.
 *
 * Throws when a key to change is spelled in the file as something other than a string (`1:`,
 * `true:`): Bun reads it as the string `"1"`, the document keeps the number 1, and a string path
 * would add a second entry beside it instead of editing it.
 */
function reconcileMap(
	doc: Document,
	path: readonly string[],
	base: Record<string, unknown>,
	target: Record<string, unknown>,
): void {
	for (const key of new Set([...Object.keys(base), ...Object.keys(target)])) {
		const before = base[key];
		const value = target[key];
		if (Bun.deepEquals(before, value)) continue;
		const childPath = [...path, key];
		if (Object.hasOwn(base, key) && !doc.hasIn(childPath)) {
			throw new Error(`key "${childPath.join(".")}" is not a string key in the document`);
		}
		if (value === undefined) {
			doc.deleteIn(childPath);
		} else if (isRecord(value) && isRecord(before) && isMap(doc.getIn(childPath, true))) {
			reconcileMap(doc, childPath, before, value);
		} else {
			doc.setIn(childPath, value);
		}
	}
}

function reconcile(source: string, target: Record<string, unknown>): string {
	const parsed: unknown = YAML.parse(source);
	const base = isRecord(parsed) ? parsed : {};
	if (Bun.deepEquals(base, target)) return source;
	const doc = parseDocument(source);
	const { indent, indentSeq } = detectBlockStyle(doc, source);
	reconcileMap(doc, [], base, target);
	// `lineWidth: 0` stops long scalars in untouched blocks from being folded.
	return doc.toString({ indent, indentSeq, lineWidth: 0 });
}

/**
 * The text of the config file at `filePath` once its content `source` becomes `target`: only the
 * keys that changed are rewritten, and the rest of the file keeps its comments, quoting, blank
 * lines, key order, indentation and list style (an inline comment keeps one space before its `#`).
 * A list that changes is replaced whole. Returns `source` itself when `target` is what it already
 * holds, and {@link serializeNewYamlConfig} when `source` is blank.
 *
 * The result is parsed back and compared with `target`. If the document cannot be edited or does
 * not round-trip (anchors, merge keys and other constructs the two YAML parsers read differently),
 * the whole file is serialized from `target`, losing its comments as it did before this existed.
 */
export function reconcileYamlConfig(filePath: string, source: string, target: Record<string, unknown>): string {
	if (source.trim() === "") return serializeNewYamlConfig(target);
	let reason: string;
	try {
		const text = reconcile(source, target);
		const reparsed: unknown = YAML.parse(text);
		if (Bun.deepEquals(isRecord(reparsed) ? reparsed : {}, target)) return text;
		reason = "edited document does not parse back to the settings";
	} catch (error) {
		reason = String(error);
	}
	logger.warn("Settings: rewrote config without preserving its comments", { path: filePath, reason });
	return serializeNewYamlConfig(target);
}
