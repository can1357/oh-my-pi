import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import { adaptSchemaForStrict, isJsonSchemaValueValid, toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { procmgr } from "@oh-my-pi/pi-utils";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { AsyncJobManager } from "../../src/async/job-manager";
import { ProcProtocolHandler } from "../../src/internal-urls/proc-protocol";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { SessionManager } from "../../src/session/session-manager";
import * as daemonClient from "../../src/daemon/client";
import type { DaemonClient, DaemonOp, UnitRef } from "../../src/daemon/protocol";
import { adoptService } from "../../src/launch/services";
import { cfgLaunchOwnerNotifications } from "../../src/tools/settings";
import { BashTool } from "../../src/tools/bash";
import { WriteTool } from "../../src/tools/write";
import { sharedBrowserDaemonName } from "../../src/tools/browser/shared-daemon";
import type { ToolSession } from "../../src/tools";
import type { UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/daemon-types";

// Without a global instance, a shell run loads the developer's own config, whose theme then stays for later files.
beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterAll(resetSettingsForTest);

/** A `proc` unit in the current project with the given board fields. */
function serviceUnit(key: string, fields: Partial<UnitSnapshot> = {}): UnitSnapshot {
	const now = Date.now();
	return {
		id: `${key}-id`,
		kind: "proc",
		scope: { kind: "project", dir: process.cwd() },
		key,
		label: key,
		generation: `${key}-gen-1`,
		state: "running",
		pids: [],
		createdAt: now,
		startedAt: now,
		restartCount: 0,
		outputBytes: 0,
		leases: 1,
		policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
		supervised: true,
		...fields,
	};
}

function unitKey(unit: UnitRef): string {
	return typeof unit === "string" ? unit : unit.key;
}

/** Client stub; `request` answers the ops a test exercises. */
function stubClient(request: (operation: DaemonOp, signal?: AbortSignal) => Promise<unknown>): DaemonClient {
	return {
		onCompletion: () => () => {},
		onNotify: () => () => {},
		onReconnect: () => () => {},
		close() {},
		request,
	} as unknown as DaemonClient;
}

// Services really spawn the configured shell with POSIX command lines. Windows
// has no `/bin/sh`, so use the product's own Git Bash discovery there.
const SERVICE_SHELL = process.platform === "win32" ? procmgr.resolveWindowsShell() : "/bin/sh";

/**
 * Settles a daemon-backed call with a plain `await` and returns its rejection message.
 */
async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	throw new Error("Expected the promise to reject");
}

function toolSession(cwd = process.cwd(), manager?: AsyncJobManager, options: { launch?: boolean } = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getAgentId: () => "Main",
		getSessionId: () => "Main",
		getSessionFile: () => null,
		asyncJobManager: manager,
		settings: Settings.isolated({
			"launch.enabled": options.launch ?? true,
			"bashInterceptor.enabled": false,
			"worktree.clone": false,
			shellPath: SERVICE_SHELL,
		}),
	} as unknown as ToolSession;
}

function steeringContext(steeringSignal: AbortSignal): AgentToolContext {
	return {
		sessionManager: SessionManager.inMemory(),
		modelRegistry: undefined,
		model: undefined,
		isIdle: () => false,
		hasQueuedMessages: () => true,
		abort: () => {},
		toolNames: [],
		toolCall: {
			batchId: "batch-1",
			index: 0,
			total: 1,
			toolCalls: [{ id: "service", name: "bash" }],
			steeringSignal,
		},
	} as unknown as AgentToolContext;
}

function runningJob(
	manager: AsyncJobManager,
	kind: "bash" | "task",
	label: string,
	options: { id?: string; ownerId?: string; agentId?: string },
) {
	const pending = Promise.withResolvers<string>();
	return manager.register(
		kind,
		label,
		async ({ signal }) => {
			signal.addEventListener("abort", () => pending.resolve("cancelled"), { once: true });
			return pending.promise;
		},
		options,
	);
}

const serviceControls = [
	["/mode", "persist"],
	["", "input"],
] as const;
const parseProc = (suffix = "") => parseInternalUrl(`proc://${suffix}`);

/**
 * Agent `Quick` finished its first run and was woken: its new turn's job asks for
 * the id `Quick`, but the settled first job still holds it, so the turn runs as `Quick-2`.
 */
async function wokenAgentSession(
	options: { launch?: boolean } = {},
): Promise<{ manager: AsyncJobManager; session: ToolSession }> {
	const manager = new AsyncJobManager({});
	const registry = new AgentRegistry();
	registry.register({ id: "Quick", displayName: "Quick", kind: "sub", parentId: "Main", session: null });
	const session = toolSession(undefined, manager, { launch: options.launch ?? false });
	session.agentRegistry = registry;
	manager.register("task", "Quick", async () => "READY", { id: "Quick", agentId: "Quick", ownerId: "Main" });
	await manager.getJob("Quick")?.promise;
	const turnJobId = runningJob(manager, "task", "Quick", { id: "Quick", agentId: "Quick", ownerId: "Main" });
	expect(turnJobId).toBe("Quick-2");
	return { manager, session };
}

describe("proc:// background jobs", () => {
	it("tells what became of a job whose row was evicted instead of reporting it not found", async () => {
		const manager = new AsyncJobManager({});
		const id = manager.register("bash", "pod install", async () => "installed", { id: "bg_98", ownerId: "Main" });
		await manager.getJob(id)?.promise;
		manager.consumeJobResults([id]);
		manager.evictCompletedJobs({ ownerId: "Main" });
		const session = toolSession(undefined, manager, { launch: false });
		const protocol = new ProcProtocolHandler();
		try {
			expect(manager.getJob(id)).toBeUndefined();
			const read = await protocol.resolve(parseProc(id), { session });
			expect(read.content).toContain("bg_98 [bash] completed");
			expect(read.content).toContain("its result reached you");
			expect(read.content).toContain("cleared when your session was reset");
			const kill = await protocol.write(parseProc(`${id}/kill`), "", { session });
			expect(kill.details?.proc).toMatchObject({ cancelled: [{ id, status: "already_completed" }] });
			const otherOwner = { ...session, getAgentId: () => "Other" } as ToolSession;
			await expect(protocol.resolve(parseProc(id), { session: otherOwner })).rejects.toThrow("not found");
		} finally {
			await manager.dispose();
		}
	});

	it("lists owned jobs, preserves delivery on read, and scopes kill to the owner", async () => {
		const manager = new AsyncJobManager({});
		const pending = Promise.withResolvers<string>();
		const id = manager.register(
			"bash",
			"compiling assets",
			async ({ signal, reportProgress }) => {
				signal.addEventListener("abort", () => pending.resolve("cancelled"), { once: true });
				await reportProgress("building 50%", { output: "building 50%" });
				return pending.promise;
			},
			{ id: "build-job", ownerId: "Main" },
		);
		runningJob(manager, "bash", "other owner's work", { id: "other-job", ownerId: "Other" });
		const session = toolSession(undefined, manager, { launch: false });
		const protocol = new ProcProtocolHandler();
		try {
			await expect(protocol.resolve(parseProc())).rejects.toThrow("requires a tool session");
			await expect(protocol.write(parseProc(`${id}/kill`), "")).rejects.toThrow("requires a tool session");
			const list = await protocol.resolve(parseProc(), { session });
			expect(list.content).toContain(`${id} [bash] running`);
			expect(list.content).not.toContain("other-job");
			expect(list.details?.proc?.jobs).toMatchObject([{ id, status: "running" }]);
			await expect(protocol.resolve(parseProc("other-job"), { session })).rejects.toThrow("not found");
			await expect(protocol.write(parseProc("other-job/kill"), "", { session })).rejects.toThrow("not found");
			const running = await protocol.resolve(parseProc(id), { session });
			expect(running.content).toContain("compiling assets");
			expect(running.content).toContain("building 50%");
			expect(running.details?.proc?.job).toMatchObject({ id, status: "running" });
			await expect(protocol.write(parseProc(id), "input", { session })).rejects.toThrow("in-process job");
			await expect(protocol.resolve(parseProc(`${id}/kill`), { session })).rejects.toThrow("write-only");
			expect(manager.getJob(id)?.status).toBe("running");
			const cancelled = await protocol.write(parseProc(`${id}/kill`), "ignored payload", { session });
			expect(cancelled.content[0]?.type === "text" ? cancelled.content[0].text : "").toContain(
				`Cancelled background job ${id}`,
			);
			expect(cancelled.details?.proc).toMatchObject({ op: "cancel", cancelled: [{ id, status: "cancelled" }] });
			expect(manager.getJob(id)?.status).toBe("cancelled");
			const settledId = manager.register("bash", "completed command", async () => "DONE", {
				id: "settled-job",
				ownerId: "Main",
			});
			await manager.getJob(settledId)?.promise;
			const settled = await protocol.resolve(parseProc(settledId), { session });
			expect(settled.content).toContain("DONE");
			expect(manager.isJobResultConsumed(settledId)).toBeFalse();
			const lateKill = await protocol.write(parseProc(`${settledId}/kill`), "", { session });
			const lateText = lateKill.content[0]?.type === "text" ? lateKill.content[0].text : "";
			expect(lateText).toContain(`Background job ${settledId} is already completed.`);
			expect(lateText).toContain("## Completed (1)");
			expect(lateText).not.toContain("## Cancelled");
		} finally {
			await manager.dispose();
		}
	});

	it("keeps an agent's finished result as completed when its run ends before the kill reaches it", async () => {
		const manager = new AsyncJobManager({});
		const registry = new AgentRegistry();
		registry.register({ id: "Quick", displayName: "Quick", kind: "sub", parentId: "Main", session: null });
		const run = Promise.withResolvers<string>();
		const id = manager.register("task", "Quick", () => run.promise, {
			id: "Quick",
			agentId: "Quick",
			ownerId: "Main",
		});
		const daemonSpy = vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(
			stubClient(async () => {
				run.resolve("the answer");
				await manager.getJob(id)?.promise;
				return { units: [] };
			}),
		);
		const session = toolSession(undefined, manager);
		session.agentRegistry = registry;
		try {
			const killed = await new ProcProtocolHandler().write(parseProc(`${id}/kill`), "", { session });
			const text = killed.content[0]?.type === "text" ? killed.content[0].text : "";
			expect(text).toContain("Killed agent Quick");
			expect(text).toContain("### Quick [task] — completed");
			expect(text).toContain("the answer");
		} finally {
			daemonSpy.mockRestore();
			await manager.dispose();
		}
	});

	it("reports a shell job that outlives its kill as running, then delivers its end", async () => {
		vi.useFakeTimers();
		const manager = new AsyncJobManager({});
		const delivered: string[] = [];
		manager.registerDeliverySink("Main", async (_jobId, text) => {
			delivered.push(text);
		});
		const exit = Promise.withResolvers<string>();
		const id = manager.register("bash", "stuck", () => exit.promise, { origin: "shellChild", ownerId: "Main" });
		const session = toolSession(undefined, manager, { launch: false });
		const killPastDeadline = async () => {
			const killing = new ProcProtocolHandler().write(parseProc(`${id}/kill`), "", { session });
			for (let turn = 0; turn < 1_000 && vi.getTimerCount() === 0; turn++) await Promise.resolve();
			expect(vi.getTimerCount()).toBe(1);
			vi.advanceTimersByTime(10_000);
			const killed = await killing;
			expect(killed.details?.proc).toMatchObject({ jobs: [{ id, status: "running" }] });
			return killed.content[0]?.type === "text" ? killed.content[0].text : "";
		};
		try {
			const first = await killPastDeadline();
			expect(first).toContain(
				`Kill sent to background job ${id}, but it is still running; its end will be delivered.`,
			);
			expect(first).toContain("## Still Running (1)");
			expect(first).not.toContain("## Cancelled");
			const second = await killPastDeadline();
			expect(second).toContain(`An earlier kill of background job ${id} is still in progress`);
			expect(second).not.toContain("already cancelled");
			exit.resolve("exit 0");
			await manager.getJob(id)?.promise;
			await manager.drainDeliveries();
			expect(delivered).toEqual(["exit 0"]);
		} finally {
			vi.useRealTimers();
			exit.resolve("");
			await manager.dispose();
		}
	});

	it.each([false, true])(
		"rejects service-only controls for known jobs without claiming they are missing (launch: %s)",
		async launch => {
			const client = stubClient(async operation => {
				if (operation.op === "list") return { units: [] };
				throw new Error(`Unexpected daemon op ${operation.op}`);
			});
			const daemonSpy = vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
			const manager = new AsyncJobManager({});
			const id = runningJob(manager, "bash", "running command", { id: "bg_12", ownerId: "Main" });
			const session = toolSession(undefined, manager, { launch });
			const protocol = new ProcProtocolHandler();
			try {
				for (const [suffix, content] of serviceControls) {
					const message = await rejectionMessage(
						protocol.write(parseProc(`${id}${suffix}`), content, { session }),
					);
					expect(message).toContain(`${id} is an in-process job`);
					expect(message).toContain("stdin and persist/session/detached modes are services-only");
					expect(message).toContain("Start long-lived work as a named service");
					expect(message).toContain("lifetime controls");
					expect(message).toContain(JSON.stringify({ path: `proc://${id}/kill`, content: "" }));
					expect(message).not.toContain("not found");

					const missing = await rejectionMessage(
						protocol.write(parseProc(`missing-job${suffix}`), content, { session }),
					);
					expect(missing).toContain("not found: missing-job");
					expect(missing).not.toContain("in-process");
				}
				expect(manager.getJob(id)?.status).toBe("running");
				expect(manager.isJobResultConsumed(id)).toBeFalse();
				if (!launch) expect(daemonSpy).not.toHaveBeenCalled();
			} finally {
				daemonSpy.mockRestore();
				await manager.dispose();
			}
		},
	);

	it("rejects writes to the proc board with service-only guidance", async () => {
		const session = toolSession(undefined, undefined, { launch: false });
		await expect(new ProcProtocolHandler().write(parseProc(), "", { session })).rejects.toThrow(
			"stdin and modes are services-only",
		);
	});

	it("answers a read of a write-only action with the write that performs it, leaving the job running", async () => {
		const manager = new AsyncJobManager({});
		const id = runningJob(manager, "bash", "running command", { id: "bg_12", ownerId: "Main" });
		const session = toolSession(undefined, manager, { launch: false });
		const protocol = new ProcProtocolHandler();
		try {
			const kill = await rejectionMessage(protocol.resolve(parseProc(`${id}/kill`), { session }));
			expect(kill).toContain("call write with");
			expect(kill).toContain(JSON.stringify({ path: "proc://bg_12/kill", content: "" }));
			expect(kill).toContain("read proc://bg_12 for its status");
			expect(manager.getJob(id)?.status).toBe("running");
			const mode = await rejectionMessage(protocol.resolve(parseProc(`${id}/mode`), { session }));
			expect(mode).toContain("call write with");
			expect(mode).toContain('"path":"proc://bg_12/mode"');
			expect(mode).toContain("persist, session, or detached");
			expect(mode).toContain("services-only");
		} finally {
			await manager.dispose();
		}
	});

	it.each([false, true])("kills only via /kill, even in plan mode (enabled: %s; #13803)", async planMode => {
		const manager = new AsyncJobManager({});
		const id = runningJob(manager, planMode ? "task" : "bash", "running command", { ownerId: "Main" });
		const session = toolSession(undefined, manager, { launch: false });
		if (planMode)
			session.getPlanModeState = () => ({
				enabled: true,
				planFilePath: "local://PLAN.md",
				workflow: "parallel",
				reentry: false,
			});
		const write = new WriteTool(session);
		try {
			await expect(write.execute("bare", { path: `proc://${id}`, content: "cancel this job" })).rejects.toThrow(
				planMode ? "Plan mode" : "in-process job",
			);
			if (!planMode)
				await expect(write.execute("empty", { path: `proc://${id}`, content: "" })).rejects.toThrow(
					"in-process job",
				);
			expect(manager.getJob(id)?.status).toBe("running");
			const result = await write.execute("kill", { path: `proc://${id}/kill`, content: "" });
			await manager.getJob(id)?.promise;
			expect(result.details?.proc).toMatchObject({ op: "cancel", cancelled: [{ id, status: "cancelled" }] });
			expect(manager.getJob(id)?.status).toBe("cancelled");
		} finally {
			await manager.dispose();
		}
	});

	it("scopes a caller without an agent id to unowned jobs and parentless agents", async () => {
		const manager = new AsyncJobManager({});
		runningJob(manager, "bash", "main's work", { id: "owned-job", ownerId: "Main" });
		manager.register("bash", "unowned work", async () => "done", { id: "unowned-job" });
		const registry = new AgentRegistry();
		registry.register({ id: "Foreign", displayName: "Foreign", kind: "sub", parentId: "Main", session: null });
		const session = toolSession(undefined, manager, { launch: false });
		session.getAgentId = () => null;
		session.agentRegistry = registry;
		const protocol = new ProcProtocolHandler();
		try {
			const list = await protocol.resolve(parseProc(), { session });
			expect(list.details?.proc?.jobs).toMatchObject([{ id: "unowned-job" }]);
			await expect(protocol.resolve(parseProc("owned-job"), { session })).rejects.toThrow("not found");
			await expect(protocol.write(parseProc("owned-job/kill"), "", { session })).rejects.toThrow("not found");
			expect(manager.getJob("owned-job")?.status).toBe("running");
			const denied = await protocol.write(parseProc("Foreign/kill"), "", { session });
			expect(denied.details?.proc).toMatchObject({ cancelled: [{ id: "Foreign", status: "not_found" }] });
			expect(registry.get("Foreign")?.status).toBe("running");
		} finally {
			await manager.dispose();
		}
	});

	it.each([false, true])("kills only owned jobless agents (job manager: %s)", async withManager => {
		const manager = withManager ? new AsyncJobManager({}) : undefined;
		const registry = new AgentRegistry();
		registry.register({ id: "Worker", displayName: "Worker", kind: "sub", parentId: "Main", session: null });
		registry.register({ id: "Foreign", displayName: "Foreign", kind: "sub", parentId: "Other", session: null });
		const session = toolSession(undefined, manager, { launch: false });
		session.agentRegistry = registry;
		const write = new WriteTool(session);
		try {
			for (const [suffix, content] of serviceControls) {
				const message = await rejectionMessage(
					write.execute("service-only", { path: `proc://Worker${suffix}`, content }),
				);
				expect(message).toContain("Worker is an in-process agent");
				expect(message).toContain("stdin and persist/session/detached modes are services-only");
				expect(message).toContain("named service");
				expect(registry.get("Worker")?.status).toBe("running");
			}
			const denied = await write.execute("foreign", { path: "proc://Foreign/kill", content: "" });
			expect(denied.details?.proc).toMatchObject({ cancelled: [{ id: "Foreign", status: "not_found" }] });
			expect(registry.get("Foreign")?.status).toBe("running");
			const killed = await write.execute("worker", { path: "proc://Worker/kill", content: "" });
			expect(killed.details?.proc).toMatchObject({ cancelled: [{ id: "Worker", status: "cancelled" }] });
			expect(registry.get("Worker")).toBeUndefined();
		} finally {
			await manager?.dispose();
		}
	});

	it("finds a woken agent by its own id once its first job row is gone", async () => {
		const { manager, session } = await wokenAgentSession();
		const protocol = new ProcProtocolHandler();
		try {
			const settled = await protocol.resolve(parseProc("Quick"), { session });
			expect(settled.details?.proc?.job).toMatchObject({ id: "Quick", status: "completed" });
			expect(settled.content).toContain("running again as job Quick-2");
			manager.evictCompletedJobs({ ownerId: "Main" });
			const running = await protocol.resolve(parseProc("Quick"), { session });
			expect(running.details?.proc?.job).toMatchObject({ id: "Quick-2", status: "running" });
			for (const [suffix, content] of serviceControls) {
				const message = await rejectionMessage(protocol.write(parseProc(`Quick${suffix}`), content, { session }));
				expect(message).toContain("Quick is an in-process job");
				expect(message).toContain("services-only");
				expect(manager.getJob("Quick-2")?.status).toBe("running");
			}

			const killed = await protocol.write(parseProc("Quick/kill"), "", { session });
			await manager.getJob("Quick-2")?.promise;
			expect(killed.details?.proc).toMatchObject({ cancelled: [{ id: "Quick-2", status: "cancelled" }] });
			expect(manager.getJob("Quick-2")?.status).toBe("cancelled");
		} finally {
			await manager.dispose();
		}
	});

	it("keeps a service named like a woken agent reachable for read and kill", async () => {
		const now = Date.now();
		const daemon = serviceUnit("Quick", { state: "ready", readyAt: now });
		const stopped: string[] = [];
		const client = stubClient(async operation => {
			if (operation.op === "list") return { units: [daemon] };
			if (operation.op === "describe") return { unit: daemon };
			if (operation.op === "logs") return { text: "serving\n", terminalOutput: "", cursor: 8, unit: daemon };
			if (operation.op === "stop") {
				stopped.push(unitKey(operation.unit));
				return { unit: { ...daemon, state: "exited", exitedAt: now } };
			}
			throw new Error(`Unexpected daemon op ${operation.op}`);
		});
		const spy = vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
		const { manager, session } = await wokenAgentSession({ launch: true });
		const protocol = new ProcProtocolHandler();
		try {
			manager.evictCompletedJobs({ ownerId: "Main" });
			const read = await protocol.resolve(parseProc("Quick"), { session });
			expect(read.details?.proc).toMatchObject({ daemon: { key: "Quick" } });

			const killed = await protocol.write(parseProc("Quick/kill"), "", { session });
			expect(killed.details?.proc).toMatchObject({ action: "stop", daemon: { key: "Quick" } });
			expect(stopped).toEqual(["Quick"]);
			expect(manager.getJob("Quick-2")?.status).toBe("running");
		} finally {
			spy.mockRestore();
			await manager.dispose();
		}
	});

	it("never offers strict-mode providers a nullable content", () => {
		const write = new WriteTool(toolSession(undefined, undefined, { launch: false }));
		const strict = adaptSchemaForStrict(toolWireSchema(write), true);
		expect(strict.strict).toBe(true);
		expect(isJsonSchemaValueValid(strict.schema, { path: "proc://bg_1/kill", content: "" })).toBe(true);
		// An optional `content` became `anyOf: [string, null]` here, and models filled the null.
		expect(isJsonSchemaValueValid(strict.schema, { path: "keep.txt", content: null })).toBe(false);
	});

	it("shows a running task's progress in the proc:// listing and its own read, but not a bash job's", async () => {
		const manager = new AsyncJobManager({});
		const pending = Promise.withResolvers<string>();
		const reported = Promise.withResolvers<void>();
		const taskId = manager.register(
			"task",
			"AcpSurface",
			async ({ jobId, reportProgress }) => {
				await reportProgress("running", {
					progress: [{ id: jobId, requests: 90, cost: 18.4, contextTokens: 160_000, contextWindow: 1_000_000 }],
				});
				reported.resolve();
				return pending.promise;
			},
			{ ownerId: "Main" },
		);
		const bashId = manager.register("bash", "sleep 60", () => pending.promise, { ownerId: "Main" });
		const session = toolSession(undefined, manager, { launch: false });
		try {
			await reported.promise;
			const proc = new ProcProtocolHandler();
			const rows = (await proc.resolve(parseProc(), { session })).content.split("\n");
			expect(rows.find(row => row.startsWith(taskId))).toMatch(
				/ \[task\] running up \S+ — AcpSurface — 90 req · \$18\.40 · ctx 160K\/1M$/,
			);
			expect(rows.find(row => row.startsWith(bashId))).toMatch(/ \[bash\] running up \S+ — sleep 60$/);
			const single = await proc.resolve(parseProc(taskId), { session });
			expect(single.content.split("\n")[0]).toMatch(
				new RegExp(`^${taskId} \\[task\\] — running — AcpSurface — \\S+ · 90 req · \\$18\\.40 · ctx 160K/1M$`),
			);
		} finally {
			pending.resolve("done");
			await manager.dispose();
		}
	});

	it("names the agent of a running task job whose job id differs from its agent id", async () => {
		// A workpool batch: job `LintPool-1-b1` runs on subagent `LintPool-1`. The job covers that agent, so the
		// jobless-agents rows leave it out, and `agent://LintPool-1-b1` reaches no agent: the job row is where
		// a caller learns the handle to message.
		const manager = new AsyncJobManager({});
		const registry = new AgentRegistry();
		registry.register({ id: "LintPool-1", displayName: "LintPool-1", kind: "sub", parentId: "Main", session: null });
		const batchId = runningJob(manager, "task", "LintPool-1-b1", {
			id: "LintPool-1-b1",
			agentId: "LintPool-1",
			ownerId: "Main",
		});
		const session = toolSession(undefined, manager, { launch: false });
		session.agentRegistry = registry;
		try {
			expect(batchId).toBe("LintPool-1-b1");
			const list = await new ProcProtocolHandler().resolve(parseProc(), { session });
			expect(list.content.split("\n")).toEqual([
				expect.stringMatching(/^LintPool-1-b1 \[task\] running up \S+ — LintPool-1-b1 — agent:\/\/LintPool-1$/),
			]);
		} finally {
			await manager.dispose();
		}
	});

	it("keeps listing jobs and agents when the daemon hangs, flagging agents with no live turn", async () => {
		const daemonSpy = vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(
			stubClient(async () => {
				throw new Error("Daemon list request timed out");
			}),
		);
		const manager = new AsyncJobManager({});
		runningJob(manager, "bash", "long build", { id: "build-job", ownerId: "Main" });
		const registry = new AgentRegistry();
		// Claims `running` but no session is streaming: the run is over.
		registry.register({ id: "Visuals", displayName: "Visuals", kind: "sub", parentId: "Main", session: null });
		const session = toolSession(undefined, manager, { launch: true });
		session.agentRegistry = registry;
		const proc = new ProcProtocolHandler();
		try {
			const list = await proc.resolve(parseProc(), { session });
			expect(list.content).toContain("build-job [bash] running");
			expect(list.content).toContain("Visuals [task] running up");
			expect(list.content).toContain("no turn in flight");
			expect(list.content).toContain("Services unavailable (daemon): Daemon list request timed out");
			const single = await proc.resolve(parseProc("Visuals"), { session });
			expect(single.content).toContain("no turn in flight");
			await expect(proc.resolve(parseProc("web"), { session })).rejects.toThrow(
				"services unavailable: Daemon list request timed out",
			);
			// The suggested kill works without the daemon; service-only actions still surface its error.
			const killed = await proc.write(parseProc("Visuals/kill"), "", { session });
			expect(killed.details?.proc).toMatchObject({ cancelled: [{ id: "Visuals", status: "cancelled" }] });
			expect(registry.get("Visuals")).toBeUndefined();
			const killedJob = await proc.write(parseProc("build-job/kill"), "", { session });
			expect(killedJob.details?.proc).toMatchObject({ cancelled: [{ id: "build-job", status: "cancelled" }] });
			await expect(proc.write(parseProc("web"), "go\n", { session })).rejects.toThrow(
				"Daemon list request timed out",
			);
		} finally {
			daemonSpy.mockRestore();
			await manager.dispose();
		}
	});

	it.each([false, true])(
		"distinguishes late delivery from a prior missed push (settled during kill: %s; #16052)",
		async during => {
			const gate = Promise.withResolvers<{ units: UnitSnapshot[] }>();
			const daemonSpy = vi
				.spyOn(daemonClient, "daemonClient")
				.mockResolvedValue(stubClient(async () => gate.promise));
			const manager = new AsyncJobManager({});
			const settled = Promise.withResolvers<string>();
			const id = manager.register("bash", "build", async () => settled.promise, { ownerId: "Main" });
			const session = toolSession(undefined, manager, { launch: true });
			const proc = new ProcProtocolHandler();
			const kill = () => proc.write(parseProc(`${id}/kill`), "", { session });
			try {
				// Keep daemon lookup pending so the job can settle during the call.
				const killing = during ? kill() : undefined;
				settled.resolve("result");
				await manager.getJob(id)?.promise;
				if (!during) manager.getJob(id)!.endTime = Date.now() - 5_000;
				gate.resolve({ units: [] });
				const { content } = await (killing ?? kill());
				const text = content[0]?.type === "text" ? content[0].text : "";
				if (during) {
					expect(text).toContain("Delivery: delivered by this call");
					expect(text).not.toContain("not auto-delivered");
				} else {
					expect(text).toContain("Delivery: not auto-delivered; recovered by this snapshot");
					expect(text).toMatch(/already finished \d+(ms|\.\ds) before this call/);
					expect(text).not.toContain("delivered by this call");
				}
			} finally {
				gate.resolve({ units: [] });
				daemonSpy.mockRestore();
				await manager.dispose();
			}
		},
	);
});

describe("bash services via proc://", () => {
	it("still rejects validation and launch failures when a steer is queued", async () => {
		const steering = new AbortController();
		const client = stubClient(async operation => {
			if (operation.op === "open") {
				// The steer lands while the launch request is in flight.
				steering.abort();
				throw new Error("Daemon cwd is not a directory");
			}
			throw new Error(`Unexpected daemon op ${operation.op}`);
		});
		const spy = vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
		const bash = new BashTool(toolSession());
		try {
			expect(
				await rejectionMessage(
					bash.execute(
						"launch-failure",
						{ command: "sleep 600", name: "launch-failure", ready: { log: "never-printed", timeout: 300 } },
						undefined,
						undefined,
						steeringContext(steering.signal),
					),
				),
			).toContain("Daemon cwd is not a directory");
			expect(
				await rejectionMessage(
					bash.execute(
						"bad-regex",
						{ command: "true", name: "bad-regex", ready: { log: "(", timeout: 300 } },
						undefined,
						undefined,
						steeringContext(steering.signal),
					),
				),
			).toContain("Invalid readiness regex");
		} finally {
			spy.mockRestore();
		}
	});

	it.each([
		{
			when: "failed before readiness",
			unit: { state: "failed", exitCode: 7 },
			ready: { log: "READY" },
			log: "missing config",
			isError: true,
		},
		{
			when: "failed after readiness",
			unit: { state: "failed", exitCode: 7, readyAt: 1 },
			ready: { log: "READY" },
			log: "READY",
			isError: false,
		},
		{
			when: "exited cleanly before readiness",
			unit: { state: "exited", exitCode: 0 },
			ready: { log: "READY" },
			log: "forked",
			isError: false,
		},
		{
			when: "failed with no ready check",
			unit: { state: "failed" },
			ready: undefined,
			log: "spawn failed",
			isError: false,
		},
	] as const)("reports a service that $when with isError $isError", async row => {
		const unit = serviceUnit("brief", row.unit);
		const client = stubClient(async operation => {
			if (operation.op === "open") return { unit, lease: "lease-1", created: true };
			if (operation.op === "logs") return { text: `${row.log}\n`, terminalOutput: "", cursor: 6, unit };
			throw new Error(`Unexpected daemon op ${operation.op}`);
		});
		const spy = vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
		try {
			const result = await new BashTool(toolSession()).execute("brief", {
				name: "brief",
				command: "./serve",
				ready: row.ready,
			});
			expect(result.isError === true).toBe(row.isError);
			expect(result.content[0]?.type === "text" ? result.content[0].text : "").toContain(row.log);
		} finally {
			spy.mockRestore();
		}
	});

	it("keeps the settled service result when a steer arrives during log retrieval", async () => {
		const now = Date.now();
		const daemon = serviceUnit("ready-service", { state: "starting", pids: [12345], owner: "Main" });
		const ready = { ...daemon, state: "ready" as const, readyAt: now };
		const logsRequested = Promise.withResolvers<void>();
		const logs = Promise.withResolvers<unknown>();
		const client = stubClient(async operation => {
			if (operation.op === "open") return { unit: daemon, lease: "lease-1", created: true };
			if (operation.op === "wait") return { unit: ready, matched: true, match: "READY" };
			if (operation.op === "logs") {
				logsRequested.resolve();
				return logs.promise;
			}
			throw new Error(`Unexpected daemon op ${operation.op}`);
		});
		const spy = vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
		const steering = new AbortController();
		try {
			const pending = new BashTool(toolSession()).execute(
				"ready-service",
				{ command: "printf 'READY\n'", name: "ready-service", ready: { log: "READY", timeout: 300 } },
				undefined,
				undefined,
				steeringContext(steering.signal),
			);
			await logsRequested.promise;
			steering.abort();
			logs.resolve({ text: "READY\n", terminalOutput: "", cursor: 6, unit: ready });
			const result = await pending;
			expect(result.details?.service).toMatchObject({
				name: "ready-service",
				state: "ready",
				ready: true,
				pid: 12345,
			});
			expect(result.content[0]?.type === "text" ? result.content[0].text : "").toContain("READY");
		} finally {
			spy.mockRestore();
		}
	});

	it.each([
		{
			label: "materialized placeholders",
			name: "",
			ready: { log: "", port: 0, host: "", timeout: 30 },
			ignored: false,
		},
		{ label: "blank fields", name: "   ", ready: { log: "", host: "" }, ignored: false },
		{ label: "timeout only", ready: { timeout: 30 }, ignored: false },
		{ label: "host only", ready: { host: "127.0.0.1" }, ignored: false },
		{ label: "log condition", ready: { log: "READY", port: 0, timeout: 30 }, ignored: true },
		{ label: "port condition", name: "", ready: { log: "", port: 1, host: "", timeout: 1 }, ignored: true },
	])("runs plain commands with $label and only warns for readiness conditions", async ({ name, ready, ignored }) => {
		const bash = new BashTool(toolSession());
		const result = await bash.execute("plain", {
			command: "printf 'PLAIN\\n'",
			timeout: 10,
			pty: false,
			name,
			ready,
		});
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		expect(result.details?.service).toBeUndefined();
		expect(text).toContain("PLAIN\n");
		expect(text.includes("[ready ignored:")).toBe(ignored);
	});

	it("retakes the lease of a service adopted without an owner after a daemon reconnect, still without an owner", async () => {
		// `launch.ownerNotifications: false`: no owner events track the unit, yet its lease must survive a reconnect.
		const adopted = serviceUnit("quiet-service", { owner: undefined, pids: [4321] });
		let reconnect: (() => void) | undefined;
		const open = vi.fn(async (_request: { key: string; owner?: string }) => ({
			unit: adopted,
			lease: "lease-2",
			created: false,
		}));
		const client = {
			...stubClient(async operation => {
				if (operation.op === "open") return { unit: adopted, lease: "lease-1", created: true };
				throw new Error(`Unexpected daemon op ${operation.op}`);
			}),
			onReconnect: (sink: () => void) => {
				reconnect = sink;
				return () => {};
			},
			open,
		} as unknown as DaemonClient;
		const spy = vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
		try {
			const session = toolSession();
			cfgLaunchOwnerNotifications.set(session.settings, false);
			await adoptService(session, "quiet-service", 4321);
			reconnect?.();
			await open.mock.results[0]?.value;
			expect(open).toHaveBeenCalledTimes(1);
			const retake = open.mock.calls[0]?.[0];
			expect(retake?.key).toBe("quiet-service");
			expect(retake?.owner).toBeUndefined();
		} finally {
			spy.mockRestore();
		}
	});

	it("gives back a retaken lease when the name now holds another ownerless service", async () => {
		const adopted = serviceUnit("quiet-service", { owner: undefined, pids: [4321] });
		const replacement = { ...adopted, id: "replacement-id" };
		let reconnect: (() => void) | undefined;
		const open = vi.fn(async (_request: { key: string; owner?: string }) => ({
			unit: replacement,
			lease: "lease-2",
			created: false,
		}));
		const released: string[] = [];
		const client = {
			...stubClient(async operation => {
				if (operation.op === "open") return { unit: adopted, lease: "lease-1", created: true };
				if (operation.op === "release") {
					released.push(operation.lease);
					return {};
				}
				throw new Error(`Unexpected daemon op ${operation.op}`);
			}),
			onReconnect: (sink: () => void) => {
				reconnect = sink;
				return () => {};
			},
			open,
		} as unknown as DaemonClient;
		const spy = vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
		try {
			const session = toolSession();
			cfgLaunchOwnerNotifications.set(session.settings, false);
			await adoptService(session, "quiet-service", 4321);
			reconnect?.();
			await open.mock.results[0]?.value;
			expect(released).toEqual(["lease-2"]);
			// The key is forgotten: a second reconnect does not retake it.
			reconnect?.();
			expect(open).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
		}
	});

	it("refuses to detach the project-shared browser, which the daemon would relaunch on an unprepared profile", async () => {
		const name = sharedBrowserDaemonName(true);
		const daemon = serviceUnit(name, { id: "shared", state: "ready", readyAt: Date.now() });
		const operations: DaemonOp["op"][] = [];
		const client = stubClient(async operation => {
			operations.push(operation.op);
			if (operation.op === "list") return { units: [daemon] };
			if (operation.op === "describe") return { unit: daemon };
			// The real daemon answers by relaunching the browser as a detached process.
			if (operation.op === "mode")
				return { unit: { ...daemon, policy: { ...daemon.policy, hold: "detached", survive: "detached" } } };
			throw new Error(`Unexpected daemon op ${operation.op}`);
		});
		const spy = vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
		try {
			await rejectionMessage(
				new ProcProtocolHandler().write(parseProc(`${name}/mode`), "detached", {
					session: toolSession(),
				}),
			);
			expect(operations).not.toContain("mode");
		} finally {
			spy.mockRestore();
		}
	});
});
