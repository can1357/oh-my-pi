import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type AsyncJob, AsyncJobManager } from "../src/async";
import { buildJobResult } from "../src/async/job-control";
import { Settings } from "../src/config/settings";
import type { ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";
import { releaseShellSessions } from "../src/exec/bash-executor";
import { runEvalShell } from "../src/eval/shell-bridge";
import { WriteTool } from "../src/tools/write";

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

/**
 * Runs `command` as a shell child and returns its settled row. The child waits until the launcher
 * has returned: one that finishes sooner is reported inline and never becomes a job.
 */
async function settleShellChild(tool: BashTool, command: string): Promise<AsyncJob> {
	const result = await tool.execute("shell-child", {
		command: `(until test -e release; do sleep 0.02; done; ${command}) &`,
	});
	const id = result.details?.backgroundJobs?.[0]?.id;
	if (!id) throw new Error("expected a published shell child");
	await Bun.write(dir.join("release"), "");
	await manager.waitForAll();
	const job = manager.getJob(id);
	if (!job) throw new Error("expected the settled child row");
	return job;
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
		expect(job).toMatchObject({
			status: "running",
			holdsRun: false,
			origin: "shellChild",
			launchToolCallId: "two",
		});
		// Not the call's own run: a `wait` issued inside the call must still see its siblings.
		expect(job?.toolCallId).toBeUndefined();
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
	expect(outer.launchToolCallId).toBe("outer");
	manager.transferJobs("worker", "parent");
	expect(outer.launchToolCallId).toBeUndefined();
	await Bun.write(dir.join("release-outer"), "");
	await outer.promise;
	const [inner] = manager.getRunningJobs({ ownerId: "parent" });
	if (!inner) throw new Error("expected surviving inner unit");
	expect(inner.launchToolCallId).toBeUndefined();
	expect(outer.errorText).toContain(`proc://${inner.id}`);
	expect(manager.cancel(inner.id, { ownerId: "worker" })).toBe(false);
	expect(manager.cancel(inner.id, { ownerId: "parent" })).toBe(true);
	await inner.promise;
});

it("lists an auto-backgrounded finite-timeout command with its deadline, not as unbounded", async () => {
	const tool = new BashTool(session());
	// A 1.2s timeout leaves a 0.2s foreground window before the call backgrounds the run.
	const result = await tool.execute("timed", { command: "sleep 30", timeout: 1.2 });
	const jobId = result.details?.async?.jobId;
	const job = jobId && manager.getJob(jobId);
	if (!job) throw new Error("expected a backgrounded job");
	const snapshot = buildJobResult(session(), manager, "wait", [job], []).content[0];
	const row = (snapshot?.type === "text" ? snapshot.text : "").split("\n").find(line => line.includes(job.id));
	expect(row).toMatch(/; deadline in \S+;/);
	expect(row).not.toContain("no deadline");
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

it("in an external host, a finite-timeout `&` child holds the run only when the host waits (#22422)", async () => {
	const command = "(echo done > marker; sleep 1) & sleep 0.3";
	const observed = await new BashTool({ ...session(), timedPromotion: false }).execute("observed-child", {
		command,
		timeout: 2,
	});
	const observedChild = observed.details?.backgroundJobs?.[0];
	if (!observedChild) throw new Error("expected a published child");
	expect(manager.getJob(observedChild.id)?.holdsRun).toBe(false);
	manager.cancel(observedChild.id);

	const tool = new BashTool({ ...session(), timedPromotion: false, waitShellJobs: true });
	const result = await tool.execute("timed-child", { command, timeout: 2 });
	const child = result.details?.backgroundJobs?.[0];
	if (!child) throw new Error("expected a published child");
	const job = manager.getJob(child.id);
	if (!job) throw new Error("expected a registered job");
	expect(job.holdsRun).toBe(true);
	await job.promise;
	expect(job.status).toBe("completed");
	expect(await Bun.file(dir.join("marker")).exists()).toBe(true);
});

it("in an external host, a strict-scope `&` child holds the run only when the host waits", async () => {
	const command = "sleep 5 & echo started";
	const observed = await new BashTool({ ...session(), timedPromotion: false, strictJobScope: true }).execute(
		"strict-observed",
		{ command },
	);
	const observedChild = observed.details?.backgroundJobs?.[0];
	if (!observedChild) throw new Error("expected a published child");
	expect(manager.getJob(observedChild.id)?.holdsRun).toBe(false);

	const waiting = await new BashTool({
		...session(),
		timedPromotion: false,
		strictJobScope: true,
		waitShellJobs: true,
	}).execute("strict-held", { command });
	const heldChild = waiting.details?.backgroundJobs?.[0];
	if (!heldChild) throw new Error("expected a published child");
	expect(manager.getJob(heldChild.id)?.holdsRun).toBe(true);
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

/** Starts `command` as an `&` job of agent `Main` and records what is later delivered to it. */
async function startOwnedChild(command: string, extra: Partial<ToolSession> = {}) {
	const owner: ToolSession = {
		...session(),
		getAgentId: () => "Main",
		settings: Settings.isolated({ "launch.enabled": false }),
		...extra,
	};
	const delivered: string[] = [];
	manager.registerDeliverySink("Main", async jobId => {
		delivered.push(jobId);
	});
	const started = await new BashTool(owner).execute("child", {
		command: `(${command}; touch ready; sleep 30) & until test -e ready; do sleep 0.02; done`,
	});
	const id = started.details?.backgroundJobs?.[0]?.id;
	if (!id) throw new Error("expected a published shell child");
	const kill = async () => {
		const result = await new WriteTool(owner).execute("kill", { path: `proc://${id}/kill`, content: "" });
		return result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
	};
	return { id, kill, delivered };
}

it("reports a killed `&` job once, as cancelled with its output, and delivers nothing later", async () => {
	const { id, kill, delivered } = await startOwnedChild("echo last words");
	const text = await kill();
	expect(text).toContain(`## Cancelled (1)\n\n- Cancelled background job ${id}.`);
	expect(text).toContain("last words");
	expect(text).not.toContain("## Completed");
	expect(text).not.toContain("## Still Running");
	await manager.drainDeliveries();
	expect(delivered).toEqual([]);
});

it("reports a killed `&` job as cancelled once it has exited, even while its output is still being saved", async () => {
	const saving = Promise.withResolvers<void>();
	const save = Promise.withResolvers<void>();
	const { id, kill, delivered } = await startOwnedChild("echo last words", {
		allocateOutputArtifact: async () => {
			saving.resolve();
			await save.promise;
			return { id: "9", path: dir.join("9.log") };
		},
	});
	vi.useFakeTimers();
	try {
		const killing = kill();
		await saving.promise;
		vi.advanceTimersByTime(10_000);
		const text = await killing;
		expect(text).toContain("## Cancelled (1)");
		expect(text).toContain(`proc://${id}/streams`);
		expect(text).not.toContain("## Still Running");
	} finally {
		vi.useRealTimers();
		save.resolve();
	}
	await manager.getJob(id)?.promise;
	await manager.drainDeliveries();
	expect(delivered).toEqual([]);
	expect(manager.getJob(id)?.resultTail?.lines).toEqual(["last words"]);
});

it("spills a settled shell child with more than 20 lines to a local artifact", async () => {
	const artifactPath = dir.join("artifacts", "7.log");
	const tool = new BashTool({
		...session(),
		allocateOutputArtifact: async () => ({ id: "7", path: artifactPath }),
	});
	const job = await settleShellChild(tool, "seq 1 300");
	expect(job.resultTail?.uri).toBe("local://7.log");
	expect(job.resultTail?.spilled).toBe(true);
	const spilled = await Bun.file(artifactPath).text();
	expect(spilled.trimEnd().split("\n")).toHaveLength(300);
	expect(spilled).toContain("1\n2\n");
	expect(spilled.trimEnd().endsWith("300")).toBe(true);
	await manager.dispose();
});

it("spills a settled shell child with 20 lines or fewer to a local artifact", async () => {
	const artifactPath = dir.join("artifacts", "8.log");
	const tool = new BashTool({
		...session(),
		allocateOutputArtifact: async () => ({ id: "8", path: artifactPath }),
	});
	const job = await settleShellChild(tool, "seq 1 5");
	expect(job.resultTail?.uri).toBe("local://8.log");
	expect(job.resultTail?.spilled).toBe(true);
	expect(await Bun.file(artifactPath).text()).toBe("1\n2\n3\n4\n5\n");
	await manager.dispose();
});

it("leaves resultTail unset and skips allocation for a silent settled shell child", async () => {
	let allocated = 0;
	const tool = new BashTool({
		...session(),
		allocateOutputArtifact: async () => {
			allocated += 1;
			return { id: "9", path: dir.join("artifacts", "9.log") };
		},
	});
	const job = await settleShellChild(tool, "true");
	expect(job.resultTail).toBeUndefined();
	expect(allocated).toBe(0);
	await manager.dispose();
});

it("keeps pipe input out of a settled shell child's result when its output is discarded", async () => {
	const saved: string[] = [];
	const tool = new BashTool({
		...session(),
		allocateOutputArtifact: async () => {
			const path = dir.join("artifacts", `${saved.length}.log`);
			saved.push(path);
			return { id: String(saved.length - 1), path };
		},
	});
	const job = await settleShellChild(tool, `{ echo "secret-1" | sed "s/secret/safe/"; } > /dev/null`);
	expect(job.status).toBe("completed");
	// The pipe stays readable on request.
	const pipe = (await job.outputs?.list())?.find(stream => stream.kind === "pipe");
	if (!pipe) throw new Error("expected a tapped pipe");
	expect((await job.outputs?.readLines(pipe.id, { from: 1, max: 1 }))?.lines[0]).toStartWith("secret-");
	expect(job.resultTail?.lines.join("\n") ?? "").not.toContain("secret-");
	for (const path of saved) expect(await Bun.file(path).text()).not.toContain("secret-");
});

it("keeps proc:// without spilled when saving a shell child artifact fails", async () => {
	const tool = new BashTool({
		...session(),
		allocateOutputArtifact: async () => {
			throw new Error("disk full");
		},
	});
	const job = await settleShellChild(tool, "seq 1 5");
	expect(job.resultTail?.uri).toBe(`proc://${job.id}/streams/0`);
	expect(job.resultTail?.spilled).toBeUndefined();
	await manager.dispose();
});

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
