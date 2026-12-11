/** Run a wrapped tool call; nothing reads per-call approval bindings, so there is no scope state to isolate. */
export function withToolApprovalScope<T>(run: () => T): T {
	return run();
}
