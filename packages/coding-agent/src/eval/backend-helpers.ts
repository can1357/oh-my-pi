/**
 * Helpers shared by the per-language eval backend definitions (js/py
 * index modules): session-id namespacing and projection of
 * executor results into the ExecutorBackend result shape.
 */
import type { ExecutorBackendResult } from "./backend";

export function namespaceSessionId(sessionId: string, prefix: string): string {
	return sessionId.startsWith(prefix) ? sessionId : `${prefix}${sessionId}`;
}

export function toExecutorBackendResult(result: ExecutorBackendResult): ExecutorBackendResult {
	return {
		output: result.output,
		exitCode: result.exitCode,
		cancelled: result.cancelled,
		truncated: result.truncated,
		artifactId: result.artifactId,
		artifactElidedBytes: result.artifactElidedBytes,
		artifactError: result.artifactError,
		totalLines: result.totalLines,
		totalBytes: result.totalBytes,
		outputLines: result.outputLines,
		outputBytes: result.outputBytes,
		elidedBytes: result.elidedBytes,
		elidedLines: result.elidedLines,
		displayOutputs: result.displayOutputs,
	};
}
