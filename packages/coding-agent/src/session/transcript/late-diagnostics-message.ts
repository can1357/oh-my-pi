import type { IncompleteDiagnostics } from "../../tools/details/lsp";

/** One file's worth of late LSP diagnostics, as carried on the transcript message. */
export interface LateDiagnosticsFile {
	path?: string;
	summary?: string;
	errored?: boolean;
	messages?: string[];
	unreported?: string[];
	incomplete?: IncompleteDiagnostics[];
}
