import { snapcompactArchiveSpan } from "../internal-urls/snapcompact-archive";
import recoveryHint from "../prompts/system/snapcompact-recovery.md" with { type: "text" };
import type { ToolSession } from "../tools/registry";

/** Only point at an archive the caller can search and read. Never render it just to offer the hint. */
export function snapcompactRecoveryHint(session: ToolSession): string {
	if (!session.isToolActive?.("grep") || !session.isToolActive("read")) return "";
	const span = snapcompactArchiveSpan(session);
	return span && span.end > span.start ? `\n${recoveryHint.trim()}` : "";
}
