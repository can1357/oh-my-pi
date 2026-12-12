import { type FileDiagnosticsResult, hasUnverifiedDiagnostics } from "../tools/details/lsp";
import type { ToolSession } from "../tools";
import { getToolConversationState } from "../tools/tool-state";
import { unreportedSummary } from "./diagnostics";
import { summarizeDiagnosticMessages } from "./utils";

const DIAGNOSTIC_LOCATION_PREFIX_RE = /^.*?:\d+:\d+\s+/;

export function diagnosticIdentity(message: string): string {
	return message.replace(DIAGNOSTIC_LOCATION_PREFIX_RE, "");
}

export class DiagnosticsLedger {
	/** Per path, each identity already reported and the server that reported it (`undefined` when unknown). */
	readonly #seen = new Map<string, Map<string, string | undefined>>();

	reduce(absPath: string, result: FileDiagnosticsResult): FileDiagnosticsResult {
		const previous = this.#seen.get(absPath);
		const current = new Map<string, string | undefined>();
		const fresh: string[] = [];
		const freshServers: string[] = [];

		for (const [index, message] of result.messages.entries()) {
			const identity = diagnosticIdentity(message);
			const server = result.messageServers?.[index];
			if (!current.has(identity)) current.set(identity, server);
			if (previous?.has(identity)) continue;
			fresh.push(message);
			if (server !== undefined) freshServers.push(server);
		}
		// An incomplete attempt cannot establish that older findings disappeared, but a
		// server whose report arrived has established it for its own findings. Retain an
		// absent identity only while the server that reported it is unverified, or when
		// that server is unknown.
		if (previous && hasUnverifiedDiagnostics(result)) {
			const unverified = new Set([
				...(result.unreported ?? []),
				...(result.incomplete ?? []).map(failure => failure.server),
			]);
			for (const [identity, server] of previous) {
				if (current.has(identity)) continue;
				if (server === undefined || unverified.has(server)) current.set(identity, server);
			}
		}
		if (current.size === 0) this.#seen.delete(absPath);
		else this.#seen.set(absPath, current);

		if (fresh.length === result.messages.length) {
			return result;
		}

		const reduced = summarizeDiagnosticMessages(fresh);
		return {
			...result,
			messages: fresh,
			messageServers: result.messageServers && freshServers,
			...reduced,
			summary: unreportedSummary(
				result.unreported ?? [],
				fresh.length > 0 || !hasUnverifiedDiagnostics(result) ? reduced.summary : undefined,
				result.incomplete,
			),
		};
	}
}

export function getDiagnosticsLedger(session: ToolSession): DiagnosticsLedger {
	const state = getToolConversationState(session);
	state.diagnosticsLedger ??= new DiagnosticsLedger();
	return state.diagnosticsLedger;
}
