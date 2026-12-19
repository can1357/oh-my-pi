import {
	type SnapcompactArchiveSpan,
	snapcompactArchiveItems,
	snapcompactArchiveSpan,
} from "../internal-urls/snapcompact-archive";
import recoveryHint from "../prompts/system/snapcompact-recovery.md" with { type: "text" };
import type { ToolSession } from "../tools/registry";
import { readColdTransiently } from "./cold-store";

function mentionsMissingPath(span: SnapcompactArchiveSpan, paths: readonly string[]): boolean {
	for (const item of snapcompactArchiveItems(span)) {
		if (!("call" in item)) continue;
		const path = item.call.arguments.path;
		if (typeof path === "string" && paths.includes(path)) return true;
		if (Array.isArray(path) && paths.some(missing => path.includes(missing))) return true;
	}
	return false;
}

/** Only point at an archive the caller can search and read. Never render it just to offer the hint. */
export function snapcompactRecoveryHint(session: ToolSession, missingPaths?: readonly string[]): string {
	if (!session.isToolActive?.("grep") || !session.isToolActive("read")) return "";
	const span = snapcompactArchiveSpan(session);
	if (!span || span.start === span.end) return "";
	if (missingPaths && !readColdTransiently(() => mentionsMissingPath(span, missingPaths))) return "";
	return `\n${recoveryHint.trim()}`;
}
