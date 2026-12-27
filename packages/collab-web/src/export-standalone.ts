/** React tool cards and session traces included by the hosted export viewer generator. */
import "./tool-render/standalone";
import "./trace-render/standalone";
import { compactionEntryLabel } from "../../coding-agent/src/session/compaction/transcript-label";
import { portableCompactionSymbols } from "../../coding-agent/src/session/compaction/portable-symbols";
import { conversationNodes } from "../../coding-agent/src/session/entry-branches";

// template.js reads raw entries, including journals in snapshots shared by older clients.
Object.assign(globalThis, {
	ompCompactionEntryLabel: (entry: Parameters<typeof compactionEntryLabel>[0]) =>
		compactionEntryLabel(entry, portableCompactionSymbols),
	ompConversationNodes: conversationNodes,
});
