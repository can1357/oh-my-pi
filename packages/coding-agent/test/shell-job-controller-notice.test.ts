import { describe, expect, it } from "bun:test";
import { Shell } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../src/async/job-manager";
import { unseenTerminalOutput } from "../src/async/wait-output";
import { shellJobController, type ShellJobLaunch } from "../src/exec/shell-job-controller";
import { buildAsyncResultBatchMessage } from "../src/session/async-job-delivery";

const SECRET = "redirected-secret-22911";

async function redirectedJob(command: string) {
	const dir = TempDir.createSync("omp-22911-");
	const manager = new AsyncJobManager({ backgroundLifecycle: "externalHost" });
	const shell = new Shell();
	const controller = shellJobController(manager);
	const launch: ShellJobLaunch = {
		manager,
		ownerId: "Main",
		sessionId: "notice-test",
		toolCallId: "launch",
		cwd: dir.path(),
		startedAt: Date.now(),
		timeout: { kind: "omitted" },
		strictScope: false,
		lifecycle: "externalHost",
	};
	const admission = controller.admit(shell, launch);
	const run = await shell.run({ cwd: dir.path(), command, observeJobs: true, jobLimit: 2 });
	const [published] = controller.publish(shell, run.jobs, launch, admission);
	if (!published) throw new Error("expected a published shell job");
	const row = manager.getJob(published.id);
	if (!row) throw new Error("expected a registered shell job");
	const waitForFileLines = async () => {
		// No event exposes native file-stream line counts, so poll the scan until the redirect lands.
		for (let i = 0; i < 200; i++) {
			const streams = (await shell.jobStreams(published.token)?.scan()) ?? [];
			if (streams.some(stream => stream.kind === "file" && stream.lines >= 1)) return;
			await Bun.sleep(25);
		}
		throw new Error("redirected file stream never gained a line");
	};
	const notice = () =>
		buildAsyncResultBatchMessage(
			[
				{
					jobId: published.id,
					result: row.errorText ?? row.resultText ?? "",
					job: row,
					durationMs: 10,
					epoch: 0,
				},
			],
			manager,
		)?.content;
	return {
		dir,
		manager,
		shell,
		published,
		row,
		waitForFileLines,
		notice,
		cleanup: async () => {
			if (row.status === "running") {
				manager.cancel(row.id);
				await row.promise.catch(() => {});
			}
			await manager.dispose();
			shell.onJobEvent(null);
			await dir.remove();
		},
	};
}

describe("shell job notices for redirect-only jobs", () => {
	it.skipIf(process.platform === "win32")(
		"completion notice carries no redirected file content",
		async () => {
			const { dir, row, waitForFileLines, notice, cleanup } = await redirectedJob(
				`(printf 'redirected-%s\\n' secret-22911 > out.txt; until test -e finish; do sleep 0.02; done) & echo started`,
			);
			try {
				await waitForFileLines();
				await Bun.write(dir.join("finish"), "");
				await row.promise;
				expect(row.resultTail).toBeUndefined();
				expect(unseenTerminalOutput(row, row.ownerId ?? "", undefined)).toBeUndefined();
				expect(notice()).not.toContain(SECRET);
			} finally {
				await cleanup();
			}
		},
		15_000,
	);

	it.skipIf(process.platform === "win32")(
		"cancellation notice carries no redirected file content",
		async () => {
			const { manager, row, waitForFileLines, notice, cleanup } = await redirectedJob(
				`(printf 'redirected-%s\\n' secret-22911 > out.txt; sleep 30) & echo started`,
			);
			try {
				await waitForFileLines();
				expect(manager.cancel(row.id)).toBe(true);
				await row.promise.catch(() => {});
				expect(row.resultTail).toBeUndefined();
				expect(unseenTerminalOutput(row, row.ownerId ?? "", undefined)).toBeUndefined();
				expect(notice()).not.toContain(SECRET);
			} finally {
				await cleanup();
			}
		},
		15_000,
	);
});
