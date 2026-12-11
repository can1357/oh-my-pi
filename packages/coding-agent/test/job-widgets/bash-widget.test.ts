import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { procmgr, TempDir } from "@oh-my-pi/pi-utils";
import * as autoBackground from "../../src/async/auto-background";
import { snapshotJobs } from "../../src/async/job-control";
import { AsyncJobManager } from "../../src/async/job-manager";
import { Settings } from "../../src/config/settings";
import { type JobWidgetAuthorRequest, JobWidgets } from "../../src/job-widgets";
import { inspectAsyncJob } from "../../src/session/async-job-views";
import { SessionManager } from "../../src/session/session-manager";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import { WaitTool } from "../../src/tools/wait";

const SHELL = process.platform === "win32" ? procmgr.resolveWindowsShell() : "/bin/sh";

function toolSession(manager: AsyncJobManager): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getAgentId: () => "Main",
		getSessionId: () => "Main",
		getSessionFile: () => null,
		getToolCallIntent: (toolCallId: string) =>
			toolCallId === "bench" ? "measure req/s under load, goal 60 req/s" : undefined,
		asyncJobManager: manager,
		settings: Settings.isolated({
			"launch.enabled": false,
			"bashInterceptor.enabled": false,
			"worktree.clone": false,
			"wait.idleTimeout": "1s",
			shellPath: SHELL,
		}),
	} as unknown as ToolSession;
}

describe("bash job widgets", () => {
	let manager: AsyncJobManager;
	let session: ToolSession;
	beforeEach(() => {
		manager = new AsyncJobManager({});
		session = toolSession(manager);
	});
	afterEach(async () => {
		await manager.dispose({ timeoutMs: 2_000 });
	});

	async function start(command: string) {
		await new BashTool(session).execute("bench", { command, timeout: 1, pty: false });
		const [job] = manager.getAllJobs({ ownerId: "Main" });
		if (!job) throw new Error("No bash job started");
		return job;
	}

	async function until<T>(read: () => T, ready: (value: T) => boolean): Promise<T> {
		for (let waited = 0; waited < 10_000; waited += 20) {
			const value = read();
			if (ready(value)) return value;
			await Bun.sleep(20);
		}
		throw new Error("Timed out waiting for the child job output");
	}

	it("draws a live widget from a pipe while `tail` still holds the command's output back", async () => {
		const requests: JobWidgetAuthorRequest[] = [];
		manager.widgets = new JobWidgets({
			authorAfterMs: 0,
			minIngestMs: 0,
			author: async request => {
				requests.push(request);
				return {
					title: "load test",
					rules: [{ from: "pipe:*", match: String.raw`^req \d+ rps=(?P<rps>\d+)` }],
					blocks: [{ kind: "spark", field: "rps", label: "req/s", unit: "req/s", better: "higher", target: 60 }],
					headline: { field: "rps", agg: "last", unit: "req/s", better: "higher" },
				};
			},
		});
		const command = "{ printf 'req 1 rps=40\\nreq 2 rps=48\\nreq 3 rps=56\\n'; sleep 30; } | tail -n 1";
		const job = await start(command);
		const view = await until(
			() => snapshotJobs(session, [job])[0]?.widget,
			widget => widget?.headline?.text === "56 req/s",
		);
		expect(job.status).toBe("running");
		expect(view).toMatchObject({
			title: "load test",
			state: "live",
			headline: { text: "56 req/s", trend: { text: "▲ 40%", tone: "success" } },
			blocks: [{ kind: "spark", values: [40, 48, 56], marks: [{ value: 60 }], last: "56 req/s" }],
		});
		// Every pipe line is data the spark already shows, so there is no stage line to repeat it.
		expect(view?.stage).toBeUndefined();
		// The author saw the command, its timeout, the call's intent, and the pipe's lines; `out` is still empty.
		expect(requests[0]?.brief).toMatchObject({
			kind: "bash",
			command,
			intent: "measure req/s under load, goal 60 req/s",
		});
		expect(requests[0]?.sources.map(source => source.id)).toEqual(["pipe:1"]);
		expect(requests[0]?.sources[0]?.label).toMatch(/printf.* → tail -n 1$/);
	}, 20_000);

	it("keeps pipe-only text in the live widget but out of the saved wait result", async () => {
		await using temp = await TempDir.create("omp-wait-widget-");
		const token = "dummy-pipe-token";
		const cwd = await fs.realpath(temp.path());
		await Bun.write(path.join(cwd, "token-file"), `${token}\n`);
		manager.widgets = new JobWidgets({ minIngestMs: 0 });
		const command = `cd '${cwd}' && printf 'public status\\n'; cat token-file | { cat >/dev/null; sleep 30; }`;
		const promote = vi.spyOn(autoBackground, "resolveAutoBackgroundWaitMs").mockReturnValue(0);
		try {
			await new BashTool(session).execute("bench", { command, timeout: 10, pty: false });
		} finally {
			promote.mockRestore();
		}
		const [job] = manager.getAllJobs({ ownerId: "Main" });
		if (!job) throw new Error("No bash job started");
		await until(
			() => snapshotJobs(session, [job], true)[0]?.widget?.stage,
			stage => stage === token,
		);

		const result = await new WaitTool(session).execute("wait", {});
		expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("public status") }]);
		expect(JSON.stringify(result.content)).not.toContain(token);

		const transcript = SessionManager.create(cwd, path.join(cwd, "sessions"));
		try {
			await transcript.ensureOnDisk();
			transcript.appendMessage({
				...result,
				role: "toolResult",
				toolName: "wait",
				toolCallId: "wait",
				isError: false,
				timestamp: Date.now(),
			});
			await transcript.flush();
			const file = transcript.getSessionFile();
			if (!file) throw new Error("Wait result was not saved");
			const saved = await Bun.file(file).text();
			expect(saved).toContain("public status");
			expect(Bun.JSONL.parse(saved).at(-1)).toMatchObject({
				message: { details: { jobs: [{ id: job.id, status: "running" }] } },
			});
			expect(saved).not.toContain(token);
			expect(result.details?.jobs?.[0]?.widget?.stage).toBe(token);
		} finally {
			await transcript.close();
		}
	});

	// A command that redirects everything prints nothing of its own: without the file as a stream, a job
	// inspector shows "no output" for as long as it runs, and its widget has no line to read.
	it("offers the file a command redirects its output into as a stream, beside the running command's trace", async () => {
		const temp = TempDir.createSync("omp-redirect-");
		try {
			const dir = await fs.realpath(temp.path());
			const job = await start(`cd '${dir}' && { printf 'round 1/3\\nround 2/3\\n'; sleep 30; } > bench.log 2>&1`);
			const inspection = await until(
				() => inspectAsyncJob(manager, "Main", job.id),
				view => Boolean(view?.streams?.[0]?.bytes && view.trace),
			);
			expect(job.status).toBe("running");
			expect(inspection?.output ?? "").toBe("");
			expect(inspection?.streams).toHaveLength(1);
			const stream = inspection?.streams?.[0];
			expect(stream).toMatchObject({
				id: "file:1",
				kind: "file",
				consumer: path.join(dir, "bench.log"),
				bytes: 20,
				open: true,
			});
			expect(stream?.tail()).toBe("round 1/3\nround 2/3\n");
			expect(job.widgetInputs?.sources().map(source => source.id)).toEqual(["out", "file:1"]);
			const states = inspection?.trace?.units.flatMap(unit => unit.nodes.map(node => node.state));
			expect(states).toContain("running");
		} finally {
			await manager.dispose({ timeoutMs: 2_000 });
			await temp.remove();
		}
	}, 20_000);
});
