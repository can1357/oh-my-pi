import * as jsc from "bun:jsc";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { collectMemoryStats } from "@oh-my-pi/pi-coding-agent/debug/profiler";
import { RawSseDebugBuffer } from "@oh-my-pi/pi-coding-agent/debug/raw-sse-buffer";
import { createReportBundle, type ReportBundleOptions } from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import { getConfigRootDir, getLogsDir, localDay, logger, setAgentDir } from "@oh-my-pi/pi-utils";
import { cleanupTempDirs, tempDir } from "../helpers/tcodingagen38";

const ENV_NAMES = ["PI_CODING_AGENT_DIR", "XDG_STATE_HOME", "HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP"] as const;
const originalEnv = ENV_NAMES.map(name => process.env[name]);
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

afterEach(async () => {
	vi.restoreAllMocks();
	ENV_NAMES.forEach((name, index) => {
		const value = originalEnv[index];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	});
	setAgentDir(originalEnv[0] ?? fallbackAgentDir);
	if (!originalEnv[0]) delete process.env.PI_CODING_AGENT_DIR;
	await cleanupTempDirs();
});

/**
 * Points the report and logs dirs at a fresh temp root. XDG_STATE_HOME is only honored on Linux/macOS;
 * elsewhere the config root follows the home dir, so redirect that instead, or the bundle lands in the
 * user's real ~/.omp/reports. A test process's logs dir lives under the temp dir, so point that too.
 */
async function isolatedRoot(): Promise<string> {
	const root = await tempDir("omp-report-");
	if (process.platform === "linux" || process.platform === "darwin") {
		await fs.mkdir(path.join(root, "state", "omp"), { recursive: true });
		process.env.XDG_STATE_HOME = path.join(root, "state");
	} else {
		process.env.HOME = root;
		process.env.USERPROFILE = root;
	}
	for (const name of ["TMPDIR", "TMP", "TEMP"]) process.env[name] = root;
	setAgentDir(fallbackAgentDir);
	await fs.mkdir(getLogsDir(), { recursive: true });
	return root;
}

/** Creates a bundle and returns its members by name. */
async function bundle(options: ReportBundleOptions) {
	const result = await createReportBundle(options);
	const members = await new Bun.Archive(await Bun.file(result.path).bytes()).files();
	const text = async (name: string) => (await members.get(name)?.text()) ?? "";
	return { result, members, text };
}

const writeLog = (name: string, content: string) => Bun.write(path.join(getLogsDir(), name), content);

describe("report bundle logs", () => {
	it("collects every same-day PID log by local day, oldest first, not only the current process", async () => {
		await isolatedRoot();
		// Log files are named with the local day (RotatingFileSink naming), not the UTC key.
		const today = localDay(new Date());
		const crashedName = `omp.${today}.4242.log`;
		const logs: Array<[string, string, number]> = [
			[crashedName, "fatal in crashed pid", 1],
			[`${crashedName}.1`, "earlier rotated crash output", 0],
			[`omp.${today}.${process.pid}.log`, "later invocation", 2],
		];
		// When the local and UTC days differ, a log named with the stale UTC key is not collected.
		const utcToday = new Date().toISOString().slice(0, 10);
		const staleUtcName = utcToday === today ? undefined : `omp.${utcToday}.4243.log`;
		if (staleUtcName) logs.push([staleUtcName, "stale utc-keyed", 3]);
		for (const [name, message, mtime] of logs) {
			await writeLog(name, `${JSON.stringify({ pid: 4242, message })}\n`);
			await fs.utimes(path.join(getLogsDir(), name), mtime, mtime);
		}

		const { result, text } = await bundle({ sessionFile: undefined });

		expect(result.files).toContain("logs.txt");
		const logsText = await text("logs.txt");
		for (const [name, message] of logs.slice(0, 3)) {
			expect(logsText).toContain(name);
			expect(logsText).toContain(message);
		}
		expect(logsText.indexOf(crashedName)).toBeLessThan(logsText.indexOf(logs[2][0]));
		if (staleUtcName) expect(logsText).not.toContain(staleUtcName);
	});

	it("includes this process's records still buffered by the batching file transport", async () => {
		await isolatedRoot();
		logger.setTransports({ console: false, file: getLogsDir() });
		const marker = `report-buffered-${crypto.randomUUID()}`;
		logger.debug("report bundle buffered probe", { marker });

		const { text } = await bundle({ sessionFile: undefined }).finally(() => logger.setTransports({ file: true }));

		const logsText = await text("logs.txt");
		expect(logsText).toContain(`omp.${localDay(new Date())}.${process.pid}.log`);
		expect(logsText).toContain(marker);
	});

	it("bundles every same-day record of the session and its subagents, past the per-file tail", async () => {
		const root = await isolatedRoot();
		const sessionFile = path.join(root, "session-main.jsonl");
		await Bun.write(
			sessionFile,
			'{"type":"title","v":1,"title":"t","updatedAt":"2026-01-01T00:00:00.000Z","pad":""}\n' +
				'{"type":"session","version":3,"id":"main-session","cwd":"/"}\n',
		);
		// A header the session loader accepts need not be compactly serialized.
		await Bun.write(
			path.join(root, "session-main", "0-Worker.jsonl"),
			'{"type": "session", "version": 3, "id": "sub-session", "cwd": "/"}\n',
		);
		// A JSONL artifact that is no subagent transcript names a session that is not ours.
		await Bun.write(
			path.join(root, "session-main", "local", "copied.jsonl"),
			'{"type":"session","version":3,"id":"copied-session","cwd":"/"}\n',
		);
		const record = (message: string, sessionId?: string) =>
			JSON.stringify({ level: "warn", pid: 4242, message, ...(sessionId ? { sessionId } : {}) });
		const lines = [
			record("main early", "main-session"),
			record("subagent early", "sub-session"),
			record("other session", "other-session"),
			record("copied artifact's session", "copied-session"),
			record("nested only", undefined).replace("}", ',"detail":{"sessionId":"main-session"}}'),
			...Array.from({ length: 1500 }, (_, i) => record(`filler ${i}`)),
			record("main late", "main-session"),
		];
		await writeLog(`omp.${localDay(new Date())}.4242.log`, `${lines.join("\n")}\n`);

		const { text } = await bundle({ sessionFile });

		// The 1000-line tail of the crashed process's file misses the early records.
		expect(await text("logs.txt")).not.toContain("main early");
		const sessionLogs = await text("session-logs.txt");
		expect(sessionLogs.split("\n").map(line => JSON.parse(line).message)).toEqual([
			"main early",
			"subagent early",
			"main late",
		]);
	});

	it("keeps the 2 MB tail cap on logs.txt when it also collects session records", async () => {
		const root = await isolatedRoot();
		const sessionFile = path.join(root, "session-main.jsonl");
		await Bun.write(sessionFile, '{"type":"session","version":3,"id":"main-session","cwd":"/"}\n');
		const big = JSON.stringify({ level: "warn", message: "big", pad: "x".repeat(3 * 1024 * 1024) });
		const last = JSON.stringify({ level: "warn", message: "last", sessionId: "main-session" });
		await writeLog(`omp.${localDay(new Date())}.4242.log`, `${big}\n${last}\n`);

		const { text } = await bundle({ sessionFile });

		// The 3 MB record starts before the tail window, so only the line after it remains.
		const logsText = await text("logs.txt");
		expect(logsText).not.toContain('"message":"big"');
		expect(logsText).toContain('"message":"last"');
		expect(await text("session-logs.txt")).toBe(last);
	});
});

describe("report bundle contents", () => {
	it("exports numeric memory diagnostics without live credentials or runtime type names", async () => {
		await isolatedRoot();
		const credential = `sk-ant-ort01-${crypto.randomUUID()}`;
		vi.spyOn(jsc, "heapStats").mockReturnValue({
			...jsc.heapStats(),
			objectTypeCounts: { [credential]: 1 },
			protectedObjectTypeCounts: { [credential]: 1 },
		});

		const { members } = await bundle({ sessionFile: undefined, memoryStats: collectMemoryStats() });

		expect(members.has("heap.heapsnapshot")).toBe(false);
		const memory = members.get("memory.json");
		if (!memory) throw new Error("Memory report missing numeric diagnostics");
		const stats: { process: Record<string, unknown>; heap: Record<string, unknown> } = await memory.json();
		for (const section of [stats.process, stats.heap]) {
			for (const key in section) expect(Number.isFinite(section[key])).toBe(true);
		}
		expect(stats.process.rss).toBeGreaterThan(0);
		expect(stats.heap.heapSize).toBeGreaterThan(0);
		for (const member of members.values()) expect(await member.text()).not.toContain(credential);
	});

	it("bundles only the current session's subtree, not unrelated co-located sessions", async () => {
		const sessionsDir = path.join(await isolatedRoot(), "sessions");
		const sessionFile = path.join(sessionsDir, "2026-08-15T00-00-00_CURRENT.jsonl");
		const artifactsDir = sessionFile.slice(0, -6);
		const files: Record<string, string> = {
			[sessionFile]: '{"type":"session","id":"CURRENT"}\n',
			[path.join(artifactsDir, "SubTask.jsonl")]: '{"type":"session","id":"SubTask"}\n',
			[path.join(artifactsDir, "SubTask", "NestedTask.jsonl")]: '{"type":"session","id":"NestedTask"}\n',
			[path.join(sessionsDir, "2026-08-10T00-00-00_OTHERA.jsonl")]: '{"type":"session","secret":"private-a"}\n',
			[path.join(sessionsDir, "2026-08-12T00-00-00_OTHERB.jsonl")]: '{"type":"session","secret":"private-b"}\n',
		};
		for (const file in files) await Bun.write(file, files[file]);

		const names = [...(await bundle({ sessionFile })).members.keys()];

		expect(names).toContain("artifacts/SubTask.jsonl");
		expect(names).toContain("artifacts/SubTask/NestedTask.jsonl");
		expect(names.some(name => name.includes("OTHERA") || name.includes("OTHERB"))).toBe(false);
	});

	it("includes captured raw SSE text with its dropped-record disclosure", async () => {
		await isolatedRoot();
		const model: Model<"anthropic-messages"> = buildModel({
			id: "claude-test",
			name: "Claude Test",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8_192,
		});
		const buffer = new RawSseDebugBuffer();
		buffer.recordResponse(
			{ status: 200, requestId: "req_report", headers: {}, metadata: { lastTransport: "sse" } },
			model,
		);
		for (let i = 0; i < 1_001; i++) {
			const data = `{"i":${i}}`;
			buffer.recordEvent({ event: "message_delta", data, raw: ["event: message_delta", `data: ${data}`] }, model);
		}
		const rawSseText = buffer.toRawText();
		expect(rawSseText).toContain(": omp-debug-dropped records=");

		const { result, text } = await bundle({ sessionFile: undefined, rawSseText });

		expect(result.files).toContain("raw-sse.txt");
		expect(await text("raw-sse.txt")).toBe(rawSseText);
	});
});
