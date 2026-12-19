import * as path from "node:path";
import {
	type SnapcompactArchiveSpan,
	snapcompactArchiveItems,
	snapcompactArchiveSpan,
} from "../internal-urls/snapcompact-archive";
import recoveryHint from "../prompts/system/snapcompact-recovery.md" with { type: "text" };
import { splitPathAndSel } from "../tools/details/read";
import { normalizePathLikeInput } from "../tools/path-utils";
import type { ToolSession } from "../tools/registry";
import { splitTopLevelDelimitedPath } from "../utils/render-utils";
import { readColdTransiently } from "./cold-store";

function mentionsMissingPath(span: SnapcompactArchiveSpan, paths: readonly string[], cwd: string): boolean {
	const missing = new Set(paths.map(file => path.resolve(cwd, file)));
	// Compare the recorded spelling without probing today's filesystem for historical paths.
	function matches(value: unknown): boolean {
		if (typeof value !== "string") return false;
		for (const part of splitTopLevelDelimitedPath(value, "semicolon")) {
			const file = splitPathAndSel(normalizePathLikeInput(part)).path;
			if (file && missing.has(path.resolve(cwd, file))) return true;
		}
		return false;
	}
	for (const item of snapcompactArchiveItems(span)) {
		if (!("call" in item)) continue;
		const value = item.call.arguments.path;
		if (Array.isArray(value) ? value.some(matches) : matches(value)) return true;
	}
	return false;
}

/** Only point at an archive the caller can search and read. Never render it just to offer the hint. */
export function snapcompactRecoveryHint(session: ToolSession, missingPaths?: readonly string[]): string {
	if (!session.isToolActive?.("grep") || !session.isToolActive("read")) return "";
	const span = snapcompactArchiveSpan(session);
	if (!span || span.start === span.end) return "";
	if (missingPaths && !readColdTransiently(() => mentionsMissingPath(span, missingPaths, session.cwd))) return "";
	return `\n${recoveryHint.trim()}`;
}
