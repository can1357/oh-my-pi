/**
 * Entry-point wrapper for benchmark CLIs that run agent sessions in-process.
 * Those sessions can leave provider keep-alive sockets and background timers
 * alive after the report is written, so the CLI exits explicitly once `main`
 * settles instead of waiting for the event loop to drain.
 */
import { postmortem } from "@oh-my-pi/pi-utils";

/** Runs `main` with postmortem handlers and exits when it settles: `process.exitCode` on success, 1 on error. */
export function runInProcessCli(main: () => Promise<void>): void {
	postmortem.installProcessHandlers();
	main()
		.then(async () => {
			// Treat the final report as the CLI boundary.
			await postmortem.quit(Number(process.exitCode ?? 0));
		})
		.catch(async error => {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			await postmortem.quit(1);
		});
}
