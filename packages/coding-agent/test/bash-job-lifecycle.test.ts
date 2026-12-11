import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../src/async";
import { Settings } from "../src/config/settings";
import { ModelRegistry } from "../src/config/model-registry";
import type { ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";
import { releaseShellSessions } from "../src/exec/bash-executor";
import { runEvalShell } from "../src/eval/shell-bridge";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm, type CustomMessage } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { WriteTool } from "../src/tools/write";
import { toolCallResponse } from "./helpers/agent-session-8";

let dir: TempDir;
let manager: AsyncJobManager;

function session(file: string | null = null): ToolSession {
	return {
		cwd: dir.path(),
		hasUI: false,
		getSessionFile: () => file,
		getSessionId: () => dir.path(),
		getSessionSpawns: () => "*",
		asyncJobManager: manager,
		settings: Settings.isolated(),
	};
}

beforeEach(() => {
	dir = TempDir.createSync("omp-bash-job-");
	manager = new AsyncJobManager({});
});

afterEach(async () => {
	manager.cancelAll();
	await manager.dispose();
	releaseShellSessions(dir.path());
	await dir.remove();
});

it("returns a short command inline without claiming any background work", async () => {
	const result = await new BashTool(session()).execute("inline", { command: "printf 'ready'" });
	const text = result.content.find(part => part.type === "text")?.text;
	expect(text).toContain("ready");
	expect(text).not.toContain("proc://");
	expect(result.details?.async).toBeUndefined();
	expect(result.details?.backgroundJobs).toBeUndefined();
	expect(manager.getAllJobs()).toEqual([]);
});

it("refuses an unbounded strict-scope command before any side effect", async () => {
	const tool = new BashTool({ ...session(), strictJobScope: true });
	await expect(tool.execute("unbounded", { command: "echo started > marker", timeout: 0 })).rejects.toThrow(
		"finite timeout",
	);
	expect(await Bun.file(dir.join("marker")).exists()).toBe(false);
	expect(manager.getAllJobs()).toEqual([]);
});

it("refuses a shell launch at capacity without starting untracked work", async () => {
	const full = new AsyncJobManager({ maxRunningJobs: 1 });
	const gate = Promise.withResolvers<string>();
	full.register("task", "occupied slot", () => gate.promise);
	try {
		const tool = new BashTool({ ...session(), asyncJobManager: full });
		const result = await tool.execute("no-slot", { command: "echo ran > marker &" });
		expect(result.isError).toBe(true);
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("background job limit") });
		expect(result.details?.backgroundJobs).toBeUndefined();
		expect(full.getAllJobs().map(job => job.type)).toEqual(["task"]);
		expect(await Bun.file(dir.join("marker")).exists()).toBe(false);
	} finally {
		gate.resolve("done");
		await full.dispose();
	}
});

it("publishes each survivor before returning a failing launcher, and preserves each status", async () => {
	const tool = new BashTool(session());
	const result = await tool.execute("two", {
		command:
			"(until test -e finish; do sleep 0.02; done; exit 3) & (until test -e finish; do sleep 0.02; done; exit 7) & echo started; exit 2",
	});
	expect(result.details?.exitCode).toBe(2);
	const jobs = result.details?.backgroundJobs ?? [];
	expect(new Set(jobs.map(job => job.id)).size).toBe(2);
	const text = result.content.find(part => part.type === "text")?.text;
	for (const { id } of jobs) {
		expect(text).toContain(`proc://${id}`);
		const job = manager.getJob(id);
		expect(job).toMatchObject({ status: "running", holdsRun: false, origin: "shellChild" });
		expect(job?.deadlineAt).toBeUndefined();
	}
	await Bun.write(dir.join("finish"), "");
	await manager.waitForAll();
	expect(jobs.map(({ id }) => manager.getJob(id)?.errorText).sort()).toEqual(["exit 3", "exit 7"]);
});

it("publishes the still-live child of a handed-off unit to its current owner", async () => {
	const tool = new BashTool({ ...session(), getAgentId: () => "worker" });
	const result = await tool.execute("outer", {
		command: "(until test -e release-outer; do sleep 0.02; done; sleep 20 & exit 3) & echo started",
	});
	const id = result.details?.backgroundJobs?.[0]?.id;
	const outer = id && manager.getJob(id);
	if (!outer) throw new Error("expected outer unit");
	manager.transferJobs("worker", "parent");
	await Bun.write(dir.join("release-outer"), "");
	await outer.promise;
	const [inner] = manager.getRunningJobs({ ownerId: "parent" });
	if (!inner) throw new Error("expected surviving inner unit");
	expect(outer.errorText).toContain(`proc://${inner.id}`);
	expect(manager.cancel(inner.id, { ownerId: "worker" })).toBe(false);
	expect(manager.cancel(inner.id, { ownerId: "parent" })).toBe(true);
	await inner.promise;
});

it("keeps the absolute finite deadline after the root spent part of it in the foreground", async () => {
	const tool = new BashTool({ ...session(), backgroundLifecycle: "interactive", timedPromotion: false });
	const result = await tool.execute("deadline", { command: "sleep 30 & sleep 0.3", timeout: 2 });
	const child = result.details?.backgroundJobs?.[0];
	if (!child?.deadlineAt) throw new Error("expected a finite child deadline");
	const job = manager.getJob(child.id);
	if (!job) throw new Error("expected registered job");
	expect(job.holdsRun).toBe(true);
	// A fresh 2s budget at publication instead of launch would exceed the child's start by ~300ms.
	expect(child.deadlineAt - job.startTime).toBeLessThan(2_100);
	await job.promise;
	expect(job.status).toBe("failed");
	expect(job.errorText).toContain("timed out");
});

it("in an external host, a finite-timeout `&` child holds the run (#22422)", async () => {
	// Non-interactive lifecycles (session() defaults to externalHost): an explicit `&`
	// job with a finite `timeout` holds the run so its result reaches the model.
	const tool = new BashTool({ ...session(), timedPromotion: false });
	const result = await tool.execute("timed-child", { command: "(echo done > marker; sleep 1) & sleep 0.3", timeout: 2 });
	const child = result.details?.backgroundJobs?.[0];
	if (!child) throw new Error("expected a published child");
	const job = manager.getJob(child.id);
	if (!job) throw new Error("expected a registered job");
	expect(job.holdsRun).toBe(true);
	await job.promise;
	expect(job.status).toBe("completed");
	expect(await Bun.file(dir.join("marker")).exists()).toBe(true);
});

it("delivers a finite-timeout `&` job's result through AgentSession in an external host (#22422)", async () => {
	// The reported failure: in `-p --wait-async`/RPC the job's result registered as a
	// passive delivery and was cleared at idle, never reaching the model. A finite
	// deadline holds the run, so the async-result wakes a follow-up turn instead.
	const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!MODEL) throw new Error("expected bundled anthropic/claude-sonnet-4-5");
	const authStorage = await AuthStorage.create(":memory:");
	try {
		authStorage.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		let calls = 0;
		const mock = createMockModel({
			handler: () => {
				calls++;
				if (calls === 1) {
					return toolCallResponse("bash", { command: "(echo delivered > marker; sleep 0.8) & sleep 0.2", timeout: 5 }, "call_bash");
				}
				return { content: ["ack"] };
			},
		});
		const toolSession: ToolSession = { ...session(), getAgentId: () => "Main" };
		const bash = new BashTool(toolSession) as unknown as AgentTool;
		const agentSession = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: MODEL, systemPrompt: ["Test"], tools: [bash] },
				convertToLlm,
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.inMemory(dir.path()),
			settings,
			modelRegistry,
			agentId: "Main",
			toolRegistry: new Map([["bash", bash]]),
			asyncJobManager: manager,
		});
		try {
			await agentSession.prompt("start the background job");
			// The turn ends while the child still runs; its completion must wake the
			// run rather than be dropped. Wait out delivery and the resumed run.
			await manager.waitForOwnerJobs("Main", { excludeSuppressed: true });
			await manager.drainDeliveries({ filter: { ownerId: "Main" } });
			await agentSession.waitForRunEnd();
			expect(mock.calls.length).toBeGreaterThanOrEqual(2);
			const followUpText = mock.calls
				.slice(1)
				.flatMap(call => call.context.messages)
				.map(message => (typeof message.content === "string" ? message.content : ""))
				.join("\n");
			expect(followUpText).toContain("delivered");
			const delivery = agentSession.agent.state.messages.find(
				(message): message is CustomMessage => message.role === "custom" && message.customType === "async-result",
			);
			expect(delivery).toBeDefined();
			expect(JSON.stringify(delivery)).toContain("delivered");
			expect(await Bun.file(dir.join("marker")).exists()).toBe(true);
		} finally {
			await agentSession.dispose();
		}
	} finally {
		authStorage.close();
	}
});

it("publishes children of eval sh without substituting their status for the root's", async () => {
	const result = await runEvalShell({ command: "sleep 30 & exit 6" }, { session: session() });
	expect(result.exitCode).toBe(6);
	const [child] = manager.getRunningJobs();
	expect(child?.origin).toBe("shellChild");
	expect(result.output).toContain(`proc://${child.id}`);
	expect(manager.cancel(child.id)).toBe(true);
	await child.promise;
});

it.skipIf(process.platform === "win32")(
	"allows a cancelled bash job to run its TERM cleanup",
	async () => {
		const script = dir.join("cleanup.sh");
		const tool = new BashTool(session());
		// The marker is renamed into place: a `>>` redirect creates it empty first, and Linux
		// reports that creation to the watcher before the write lands.
		await Bun.write(
			script,
			"trap 'sleep 0.2; printf cleaned > cleaned.tmp; mv cleaned.tmp cleaned; exit 0' TERM\nprintf 'ready\\n'\nwhile :; do :; done\n",
		);
		const ready = Promise.withResolvers<void>();
		const result = await tool.execute(
			"term-cleanup",
			{ command: `sh ${JSON.stringify(script)}`, timeout: 1 },
			undefined,
			update => {
				if (update.content?.some(block => block.type === "text" && block.text.includes("ready"))) ready.resolve();
			},
		);
		await ready.promise;
		const id = result.details?.async?.jobId;
		if (!id) throw new Error("expected background job");
		const watchAbort = new AbortController();
		const watcher = fs.watch(dir.path(), { signal: watchAbort.signal });
		const cleaned = (async () => {
			for await (const event of watcher) {
				if (event.filename === "cleaned") return true;
			}
			return false;
		})();
		// A real subprocess handles TERM; fake timers cannot bound its OS-level cleanup.
		const deadline = Promise.withResolvers<false>();
		const watchdog = setTimeout(() => deadline.resolve(false), 3_000);
		try {
			const cancelled = await new WriteTool(session()).execute("cancel-cleanup", {
				path: `proc://${id}/kill`,
				content: "",
			});
			expect(cancelled.details?.proc).toMatchObject({ cancelled: [{ id, status: "cancelled" }] });
			await manager.waitForAll();
			expect(await Promise.race([cleaned, deadline.promise])).toBe(true);
			expect(await Bun.file(dir.join("cleaned")).text()).toBe("cleaned");
		} finally {
			clearTimeout(watchdog);
			watchAbort.abort();
			await cleaned.catch(() => {});
		}
	},
	10_000,
);

it.skipIf(process.platform === "win32")("gives a background job the session identity", async () => {
	const sessionFile = dir.join("sessions", "bg.jsonl");
	const result = await new BashTool(session(sessionFile)).execute("bg-env", {
		command: `printf '%s|%s|%s' "$PI_SESSION_ID" "$PI_SESSION_FILE" "$PI_TOOL_CALL_ID" > env.txt`,
		timeout: 1,
	});
	if (!result.details?.async?.jobId) throw new Error("expected background job");
	await manager.waitForAll();
	expect(await Bun.file(dir.join("env.txt")).text()).toBe(`${dir.path()}|${sessionFile}|bg-env`);
});
