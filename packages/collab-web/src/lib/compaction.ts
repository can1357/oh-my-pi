import type { AgentEvent } from "@oh-my-pi/pi-wire";
import type {
	ManualCompactionEndEvent,
	ManualCompactionStartEvent,
} from "../../../coding-agent/src/modes/rpc/wire/rpc-wire.generated";
import { compactionLabel, type IdleCompactionMarkerInfo } from "../../../coding-agent/src/session/compaction/labels";
import { portableCompactionSymbols } from "../../../coding-agent/src/session/compaction/portable-symbols";
import type { Notice } from "./client";

type CompactionEvent =
	| Extract<AgentEvent, { type: "auto_compaction_start" | "auto_compaction_end" }>
	| ManualCompactionStartEvent
	| ManualCompactionEndEvent;

/** A browser notice describes the outcome the host reported, not just the method it requested. */
export function compactionNotice(
	event: CompactionEvent,
	committed?: { readonly method?: unknown; readonly trigger?: IdleCompactionMarkerInfo["trigger"] },
): Required<Pick<Notice, "compaction" | "level" | "message">> {
	if (event.type === "auto_compaction_start" || event.type === "manual_compaction_start") {
		const automatic = event.type === "auto_compaction_start";
		const label = compactionLabel(automatic ? event.action : event.mode, "running", portableCompactionSymbols);
		return { compaction: "running", level: "info", message: automatic ? `${label} (${event.reason})` : label };
	}

	const action = event.type === "auto_compaction_end" ? event.action : undefined;
	const details = event.result?.details;
	const method =
		committed?.method ?? (details && typeof details === "object" && "method" in details ? details.method : action);
	const label = compactionLabel(method, "pending", portableCompactionSymbols, committed?.trigger);
	const diagnostic = event.errorMessage ? `: ${event.errorMessage}` : "";
	if (event.aborted) return { compaction: "ended", level: "info", message: `${label} cancelled${diagnostic}` };
	if (event.skipped) return { compaction: "ended", level: "info", message: `${label} skipped${diagnostic}` };
	// Model-only shake/spotlight and legacy handoffs can succeed without returning a summary.
	const modelOnly = action === "shake" || action === "spotlight" || action === "handoff";
	if (committed || event.result || (modelOnly && !event.errorMessage)) {
		const done = compactionLabel(method, "done", portableCompactionSymbols, committed?.trigger);
		return { compaction: "ended", level: event.errorMessage ? "warning" : "info", message: done + diagnostic };
	}
	if (event.errorMessage) {
		// A shake can reclaim some tokens and still warn that a fallback is needed.
		return { compaction: "ended", level: modelOnly ? "warning" : "error", message: label + diagnostic };
	}
	return { compaction: "ended", level: "info", message: `${label} ended` };
}
