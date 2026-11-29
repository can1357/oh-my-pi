import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { requestDebugAction } from "@oh-my-pi/pi-coding-agent/cli/debug-cli";
import { processStartTime } from "@oh-my-pi/pi-coding-agent/daemon/children";
import {
	checkDebugTarget,
	DEFAULT_DEBUG_REQUEST,
	debugDonePath,
	debugReadyPath,
	debugRequestPath,
	parseDebugRequest,
	parseDebugResult,
} from "@oh-my-pi/pi-coding-agent/debug/debug-request";
import { type DebugActionRunner, handleDebugSignal } from "@oh-my-pi/pi-coding-agent/debug/debug-signal";
import { parseCpuProfile } from "@oh-my-pi/pi-coding-agent/utils/cpuprofile";
import { isPidAlive, TempDir } from "@oh-my-pi/pi-utils";

const PID = 424242;

describe("parseDebugRequest", () => {
	it("defaults a missing or empty request to a 10 s profile", () => {
		expect(parseDebugRequest(undefined)).toEqual(DEFAULT_DEBUG_REQUEST);
		expect(parseDebugRequest("  \n")).toEqual({ action: "profile", seconds: 10 });
	});

	it("keeps action, seconds and id", () => {
		expect(parseDebugRequest('{"action":"memory","id":"abc"}')).toEqual({ action: "memory", seconds: 10, id: "abc" });
		expect(parseDebugRequest('{"action":"profile","seconds":2.5}')).toEqual({ action: "profile", seconds: 2.5 });
	});

	it.each([
		["not json", "{"],
		["not an object", "[]"],
		["unknown action", '{"action":"heapdump"}'],
		["zero seconds", '{"action":"profile","seconds":0}'],
		["too long", '{"action":"profile","seconds":601}'],
		["string seconds", '{"action":"profile","seconds":"3"}'],
	])("rejects %s", (_name, text) => {
		expect(() => parseDebugRequest(text)).toThrow();
	});
});

describe("handleDebugSignal", () => {
	let tmp: TempDir;
	let dir: string;
	let reportsDir: string;

	beforeEach(async () => {
		tmp = await TempDir.create("@omp-debug-signal-");
		dir = path.join(tmp.path(), "debug");
		reportsDir = path.join(tmp.path(), "reports");
	});
	afterEach(async () => {
		await tmp.remove();
	});

	const readDone = async () => parseDebugResult(await Bun.file(debugDonePath(PID, dir)).text());

	it("consumes the request, dispatches its action, and writes a matching result", async () => {
		await fs.mkdir(dir, { recursive: true });
		await Bun.write(debugRequestPath(PID, dir), JSON.stringify({ action: "memory", id: "req-1" }));
		const seen: string[] = [];
		const runner: DebugActionRunner = async (request, outDir) => {
			seen.push(`${request.action}:${outDir}`);
			return { path: path.join(outDir, "out.json"), summary: "fine" };
		};
		const result = await handleDebugSignal({
			pid: PID,
			dir,
			reportsDir,
			runners: { profile: runner, report: runner, memory: runner },
		});

		expect(seen).toEqual([`memory:${reportsDir}`]);
		const expected = {
			ok: true,
			action: "memory",
			path: path.join(reportsDir, "out.json"),
			summary: "fine",
			id: "req-1",
		} as const;
		expect(result).toEqual(expected);
		expect(await readDone()).toEqual(expected);
		expect(await Bun.file(debugRequestPath(PID, dir)).exists()).toBe(false);
	});

	it("reports a malformed request as a failure that still carries the client id", async () => {
		await fs.mkdir(dir, { recursive: true });
		await Bun.write(debugRequestPath(PID, dir), JSON.stringify({ action: "heapdump", id: "req-2" }));
		await handleDebugSignal({ pid: PID, dir, reportsDir });
		const done = await readDone();
		expect(done?.ok).toBe(false);
		expect(done?.id).toBe("req-2");
		expect(done && !done.ok && done.error).toContain("unknown debug action");
	});

	it("reports a failing action with its name and error", async () => {
		const failing: DebugActionRunner = async () => {
			throw new Error("boom");
		};
		await fs.mkdir(dir, { recursive: true });
		await Bun.write(debugRequestPath(PID, dir), JSON.stringify({ action: "report" }));
		await handleDebugSignal({
			pid: PID,
			dir,
			reportsDir,
			runners: { profile: failing, report: failing, memory: failing },
		});
		expect(await readDone()).toEqual({ ok: false, action: "report", error: "boom" });
	});

	it("ignores a signal while an action runs and leaves the second request for later", async () => {
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const slow: DebugActionRunner = async () => {
			started.resolve();
			await gate.promise;
			return { path: "/slow" };
		};
		const runners = { profile: slow, report: slow, memory: slow };
		await fs.mkdir(dir, { recursive: true });
		await Bun.write(debugRequestPath(PID, dir), JSON.stringify({ action: "report", id: "first" }));
		const first = handleDebugSignal({ pid: PID, dir, reportsDir, runners });
		// The runner starts only after the first request was consumed; then queue another.
		await started.promise;
		await Bun.write(debugRequestPath(PID, dir), JSON.stringify({ action: "report", id: "second" }));

		expect(await handleDebugSignal({ pid: PID, dir, reportsDir, runners })).toBeUndefined();
		gate.resolve();
		expect((await first)?.id).toBe("first");
		expect(JSON.parse(await Bun.file(debugRequestPath(PID, dir)).text()).id).toBe("second");
	});

	// Real time: the action profiles this thread through the inspector for its window.
	it("profile writes a per-thread cpuprofile, folded stacks, and a summary", async () => {
		await fs.mkdir(dir, { recursive: true });
		await Bun.write(debugRequestPath(PID, dir), JSON.stringify({ action: "profile", seconds: 0.3 }));
		const pending = handleDebugSignal({ pid: PID, dir, reportsDir });
		const end = Date.now() + 200;
		let spin = 0;
		while (Date.now() < end) spin += Math.sqrt(spin + 1);
		const result = await pending;

		expect(result?.ok).toBe(true);
		const captureDir = result?.ok ? result.path : "";
		expect(path.dirname(captureDir)).toBe(reportsDir);
		expect((await fs.readdir(captureDir)).sort()).toEqual(["main.cpuprofile", "main.folded", "summary.md"]);
		expect(parseCpuProfile(await Bun.file(path.join(captureDir, "main.cpuprofile")).text())).not.toBeNull();
		expect(await Bun.file(path.join(captureDir, "summary.md")).text()).toContain("## main");
	});
});

describe("omp debug target check", () => {
	let tmp: TempDir;
	let child: Bun.Subprocess;

	beforeEach(async () => {
		tmp = await TempDir.create("@omp-debug-target-");
		// A live process without the handler: SIGUSR2 would kill it.
		child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
	});
	afterEach(async () => {
		child.kill();
		await child.exited;
		await tmp.remove();
	});

	const request = () => requestDebugAction({ action: "report", pid: String(child.pid), json: false }, tmp.path());

	it("refuses a pid without a ready record and never signals it", async () => {
		await expect(request()).rejects.toThrow("does not advertise the omp debug handler");
		expect(child.exitCode).toBeNull();
		expect(isPidAlive(child.pid)).toBe(true);
		expect(await Bun.file(debugRequestPath(child.pid, tmp.path())).exists()).toBe(false);
	});

	it("refuses and removes a ready record whose start time names another process", async () => {
		const startedAt = processStartTime(child.pid);
		if (startedAt === undefined) throw new Error("platform must report process start times");
		const ready = debugReadyPath(child.pid, tmp.path());
		await Bun.write(ready, JSON.stringify({ pid: child.pid, startedAt: startedAt - 60_000 }));

		await expect(request()).rejects.toThrow("is not the omp that advertised");
		expect(isPidAlive(child.pid)).toBe(true);
		expect(await Bun.file(ready).exists()).toBe(false);
	});

	it("accepts a ready record matching the live process", async () => {
		const startedAt = processStartTime(child.pid);
		await Bun.write(debugReadyPath(child.pid, tmp.path()), JSON.stringify({ pid: child.pid, startedAt }));
		expect(await checkDebugTarget(child.pid, tmp.path())).toBeUndefined();
	});
});
