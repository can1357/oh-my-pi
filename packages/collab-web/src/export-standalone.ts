/** React tool cards and session traces included by the hosted export viewer generator. */
import { renderToString } from "katex";
import "./tool-render/standalone";
import "./trace-render/standalone";
import { compactionEntryLabel } from "../../coding-agent/src/session/compaction/transcript-label";
import { portableCompactionSymbols } from "../../coding-agent/src/session/compaction/portable-symbols";
import { registerKatexRenderer } from "./components/transcript/math";

// The export viewer is a single classic bundle and must render math before it
// paints; the live web app loads this same renderer from a deferred chunk.
registerKatexRenderer(renderToString);

// template.js reads raw entries, including journals in snapshots shared by older clients.
Object.assign(globalThis, {
	ompCompactionEntryLabel: (entry: Parameters<typeof compactionEntryLabel>[0]) =>
		compactionEntryLabel(entry, portableCompactionSymbols),
});
