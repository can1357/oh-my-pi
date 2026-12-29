import { fuzzyRank } from "../../utils/fuzzy";
import { type Extension } from "./types";

function extensionSearchText(ext: Extension): string {
	return [ext.name, ext.displayName, ext.description || "", ext.trigger || "", ext.source.providerName, ext.kind].join(
		" ",
	);
}

/**
 * Apply fuzzy filter to extensions, best matches first.
 */
export function applyFilter(extensions: Extension[], query: string): Extension[] {
	if (!query.trim()) {
		return extensions;
	}

	// Lowercased first: a camelCase query stays one token instead of splitting in two.
	return fuzzyRank(extensions, query.toLowerCase(), extensionSearchText).map(result => result.item);
}
