/**
 * `edit` calls in the replace shape other harnesses use: pi/Claude-style `{path, edits: [{oldText, newText}]}`
 * (the array often sent as a JSON string) and flat `{path, old_str, new_str}`. {@link replaceArguments} renames
 * them to the `replace` engine's arguments, and every edit mode runs them through that engine.
 */
import { isRecord, parseJsonWithRepair } from "@oh-my-pi/pi-utils";

/** Names harnesses give a replacement's old text, canonical first. */
export const REPLACE_OLD_KEYS = ["old_string", "oldText", "old_text", "oldString", "old_str", "old"] as const;
/** Names harnesses give a replacement's new text, canonical first. */
export const REPLACE_NEW_KEYS = ["new_string", "newText", "new_text", "newString", "new_str", "new"] as const;
const REPLACE_ALL_KEYS = ["replace_all", "replaceAll"] as const;
const REPLACE_FIELDS = [REPLACE_OLD_KEYS, REPLACE_NEW_KEYS, REPLACE_ALL_KEYS] as const;

/** Whether `record` holds a replacement's old or new text under any name. */
function namesReplacement(record: Record<string, unknown>): boolean {
	for (const key of REPLACE_OLD_KEYS) if (Object.hasOwn(record, key)) return true;
	for (const key of REPLACE_NEW_KEYS) if (Object.hasOwn(record, key)) return true;
	return false;
}

/**
 * `record` with each replacement field under its canonical name, valued from the first of its names present
 * (canonical first); `record` itself when it uses no other name.
 */
function withCanonicalNames(record: Record<string, unknown>): Record<string, unknown> {
	let renamed: Record<string, unknown> | undefined;
	for (const names of REPLACE_FIELDS) {
		const canonical = names[0];
		for (let index = 1; index < names.length; index++) {
			const alias = names[index]!;
			if (!Object.hasOwn(record, alias)) continue;
			renamed ??= { ...record };
			if (!Object.hasOwn(renamed, canonical)) renamed[canonical] = record[alias];
			delete renamed[alias];
		}
	}
	return renamed ?? record;
}

/**
 * `edits` as a list of replacements: a JSON string decodes, and a lone replacement becomes a list of one.
 * Undefined unless every entry holds replacement text.
 */
function replacementEntries(edits: unknown): Record<string, unknown>[] | undefined {
	let value = edits;
	if (typeof value === "string") {
		try {
			value = parseJsonWithRepair<unknown>(value);
		} catch {
			return undefined;
		}
	}
	const entries: unknown[] = Array.isArray(value) ? value : [value];
	if (entries.length === 0) return undefined;
	for (const entry of entries) if (!isRecord(entry) || !namesReplacement(entry)) return undefined;
	return entries as Record<string, unknown>[];
}

/**
 * `args` in the `replace` engine's names when they are a replacement written another harness's way: `edits`
 * whose every entry holds replacement text (a batch), or old or new text at the root (one replacement).
 * Undefined for any other call, including one that carries an `input` payload.
 */
export function replaceArguments(args: Record<string, unknown>): Record<string, unknown> | undefined {
	if (typeof args.input === "string" || typeof args._input === "string") return undefined;
	const entries = Object.hasOwn(args, "edits") ? replacementEntries(args.edits) : undefined;
	if (entries) return { ...args, edits: entries.map(withCanonicalNames) };
	return namesReplacement(args) ? withCanonicalNames(args) : undefined;
}

/** Whether `edit` arguments are a `replace` call in the engine's own names: one replacement, or a batch. */
export function isReplaceCall(args: unknown): boolean {
	if (!isRecord(args) || typeof args.input === "string") return false;
	if (typeof args.old_string === "string") return true;
	const { edits } = args;
	return (
		Array.isArray(edits) &&
		edits.length > 0 &&
		edits.every(entry => isRecord(entry) && typeof entry.old_string === "string")
	);
}
