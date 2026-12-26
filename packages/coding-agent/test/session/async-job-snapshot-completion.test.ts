import { describe, expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { asyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/async-job-views";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { useSessionHarness } from "../helpers/agent-session-8";

describe.skipIf(process.platform === "win32")("native shell children on session dispose", () => {
	const harness = useSessionHarness();
	it.each(["interactive", "externalHost"] as const)(
		"applies the %s policy to an unregistered nohup job",
		async lifecycle => {
			const manager = new AsyncJobManager({ backgroundLifecycle: lifecycle });
			const sessionManager = SessionManager.inMemory(harness.cwd);
			const tools: ToolSession = {
				settings: Settings.isolated(),
				asyncJobManager: manager,
				backgroundLifecycle: lifecycle,
				cwd: harness.cwd,
				hasUI: false,
				getAgentId: () => "Main",
				getSessionId: () => sessionManager.getSessionId(),
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
			};
			const { session } = harness.create({
				sessionManager,
				config: { agentId: "Main", asyncJobManager: manager, evalToolSession: tools },
			});
			let pid: number | undefined;
			try {
				await new BashTool(tools).execute("launch", { command: "nohup /bin/sleep 120 >/dev/null 2>&1 &" });
				const [row] = manager.getRunningJobs({ ownerId: "Main" });
				expect(row?.origin).toBe("shellChild");
				pid = row?.process?.adoptablePid;
				if (pid === undefined) throw new Error("expected a standalone external process");
				process.kill(pid, 0);
				await session.dispose();
				if (lifecycle === "interactive") {
					expect(() => process.kill(pid!, 0)).toThrow();
					pid = undefined;
				} else {
					process.kill(pid, 0);
					expect(manager.getJob(row!.id)).toBeUndefined();
				}
			} finally {
				if (pid !== undefined) {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
				await session.dispose();
				await manager.dispose();
			}
		},
	);
});

// Extensions read a running subagent's completion self-estimate and stage off the snapshot; a collided job id
// (`Beta-2`) must read its own agent's record, and a settled job carries neither.
it("snapshots a running task's completionPercent and stage from its own agent's progress record", async () => {
	const manager = new AsyncJobManager({ onJobComplete: () => {} });
	const done = Promise.withResolvers<string>();
	const reported = Promise.withResolvers<void>();
	const jobId = manager.register(
		"task",
		"Beta",
		async ({ reportProgress }) => {
			await reportProgress("running", {
				progress: [
					{ id: "Alpha", completionPercent: 10, stage: "reading the spec" },
					{ id: "Beta", completionPercent: 60, stage: "  writing\n\tthe   report  " },
				],
			});
			reported.resolve();
			return done.promise;
		},
		{ ownerId: "main", id: "Beta-2", agentId: "Beta" },
	);
	await reported.promise;

	const running = asyncJobSnapshot(manager, "main").running.find(job => job.id === jobId);
	expect(running?.completionPercent).toBe(60);
	expect(running?.stage).toBe("writing the report");

	done.resolve("ok");
	await manager.waitForAll();
	const settled = asyncJobSnapshot(manager, "main").recent.find(job => job.id === jobId);
	expect(settled?.completionPercent).toBeUndefined();
	expect(settled?.stage).toBeUndefined();
});
