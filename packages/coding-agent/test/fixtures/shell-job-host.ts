import { once } from "node:events";
import { Shell } from "@oh-my-pi/pi-natives";
import { AsyncJobManager } from "../../src/async/job-manager";
import { shellJobController, type ShellJobLaunch } from "../../src/exec/shell-job-controller";

for (const lifecycle of ["externalHost", "interactive"] as const) {
	const manager = new AsyncJobManager({ backgroundLifecycle: lifecycle });
	const shell = new Shell();
	const controller = shellJobController(manager);
	const launch: ShellJobLaunch = {
		manager,
		ownerId: "Main",
		sessionId: lifecycle,
		toolCallId: "launch",
		cwd: process.cwd(),
		startedAt: Date.now(),
		timeout: { kind: "omitted" },
		strictScope: false,
		lifecycle,
	};
	const admission = controller.admit(shell, launch);
	const { jobs } = await shell.run({ command: "/bin/sleep 30 >/dev/null 2>&1 & echo $!", observeJobs: true });
	const [job] = controller.publish(shell, jobs, launch, admission);
	if (!job?.pid || !process.send) throw new Error("expected a held OS child and an IPC parent");
	const release = once(process, "message");
	process.send(job.pid);
	await release;
	if (!(await manager.dispose())) throw new Error(`failed to close ${lifecycle} job manager`);
}
process.disconnect?.();
