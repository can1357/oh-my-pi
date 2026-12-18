/**
 * Wait for a long-running `serve` command to be stopped by SIGINT/SIGTERM. `onSignal` runs for each signal received
 * (once per kind) and must settle `stopped`; both listeners are removed however `stopped` settles. Shared by the auth
 * broker and auth gateway CLIs.
 */
export async function untilShutdownSignal(
	onSignal: (signal: NodeJS.Signals) => void,
	stopped: Promise<void>,
): Promise<void> {
	const onSigint = (): void => onSignal("SIGINT");
	const onSigterm = (): void => onSignal("SIGTERM");
	process.once("SIGINT", onSigint);
	process.once("SIGTERM", onSigterm);
	try {
		await stopped;
	} finally {
		process.off("SIGINT", onSigint);
		process.off("SIGTERM", onSigterm);
	}
}
