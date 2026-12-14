/**
 * SIGUSR2 handler behind `omp debug`: runs one debug action on this live
 * process, out of band of the TUI (protocol in `./debug-request`).
 *
 * - `profile`: CPU-profiles the main thread and every booted subagent worker
 *   for the same window; one directory per capture with a `.cpuprofile` and
 *   folded stacks per thread plus `summary.md`.
 * - `report`: the `/debug` dump bundle for this process's main session, with
 *   every agent's state, latest provider request and raw SSE capture.
 * - `memory`: post-GC memory counters as JSON, plus the `/debug` memory bundle.
 *
 * Actions need the main event loop: a wedged main thread never answers.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { formatBytes, getReportsDir, isEnoent, logger, withTimeout } from "@oh-my-pi/pi-utils";
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import { type AgentSessionHandle, isLocalAgentSession } from "../session/agent-session-handle";
import { existingSubagentWorkerPool } from "../thread/subagent-worker";
import { writeFileAtomically } from "../utils/atomic-file";
import { cpuProfileToFolded, renderCpuProfile } from "../utils/cpuprofile";
import {
	type DebugAction,
	type DebugRequest,
	type DebugResult,
	debugDonePath,
	debugRequestPath,
	parseDebugRequest,
} from "./debug-request";
import { type CpuProfile, captureCpuProfile, collectMemoryStats } from "./profiler";
import { snapshotAgents } from "./agents";
import { createReportBundle, type ReportBundleOptions } from "./report-bundle";

/** How long a worker may overrun the profile window before its capture counts as failed. */
const WORKER_PROFILE_GRACE_MS = 15_000;

/** What a finished action reports. */
export interface DebugActionOutput {
	path: string;
	summary?: string;
}

/** Runs one action; `reportsDir` is where its files go. */
export type DebugActionRunner = (request: DebugRequest, reportsDir: string) => Promise<DebugActionOutput>;

/** Overrides for {@link handleDebugSignal}; production uses none. */
export interface DebugSignalOptions {
	pid?: number;
	/** Request/result directory (default `~/.omp/debug`). */
	dir?: string;
	/** Output directory (default `~/.omp/reports`). */
	reportsDir?: string;
	runners?: Readonly<Record<DebugAction, DebugActionRunner>>;
}

/** Action in flight (`"request"` while its file is still being read). */
let running: string | undefined;

/**
 * Consume this process's debug request, run it, and write its result file.
 * Returns the result, or `undefined` when another action is still running
 * (the signal is ignored and the request stays for a later signal).
 */
export async function handleDebugSignal(options: DebugSignalOptions = {}): Promise<DebugResult | undefined> {
	if (running) {
		logger.info("Ignoring SIGUSR2: a debug action is already running", { action: running });
		return undefined;
	}
	const pid = options.pid ?? process.pid;
	const requestFile = debugRequestPath(pid, options.dir);
	// Claimed before the first await: a second signal during the read is ignored too.
	running = "request";
	let result: DebugResult;
	let action = "request";
	let id: string | undefined;
	try {
		const text = await takeFile(requestFile);
		id = requestId(text);
		const request = parseDebugRequest(text);
		action = running = request.action;
		const runner = (options.runners ?? DEBUG_ACTION_RUNNERS)[request.action];
		const output = await runner(request, options.reportsDir ?? getReportsDir());
		result = { ok: true, action: request.action, ...output, ...(id === undefined ? {} : { id }) };
		logger.info("Debug action finished", { action: request.action, path: output.path });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		result = { ok: false, action, error: message, ...(id === undefined ? {} : { id }) };
		logger.warn("Debug action failed", { action, err: error });
	}
	try {
		await fs.mkdir(path.dirname(requestFile), { recursive: true });
		await writeFileAtomically(debugDonePath(pid, options.dir), `${JSON.stringify(result, null, 2)}\n`);
	} catch (error) {
		logger.error("Failed to write debug action result", { err: error });
	} finally {
		running = undefined;
	}
	return result;
}

/** The client token of a request file, even when the rest of it is invalid, so its client still gets the error. */
function requestId(text: string | undefined): string | undefined {
	if (text === undefined) return undefined;
	try {
		const id: unknown = Reflect.get(Object(JSON.parse(text)), "id");
		return typeof id === "string" ? id : undefined;
	} catch {
		return undefined;
	}
}

/** Read and delete `file`; `undefined` when it does not exist. */
async function takeFile(file: string): Promise<string | undefined> {
	let text: string;
	try {
		text = await Bun.file(file).text();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	await fs.rm(file, { force: true });
	return text;
}

/** One thread's settled capture. */
interface ThreadCapture {
	readonly name: string;
	readonly result: PromiseSettledResult<CpuProfile>;
}

/** Profile main and every booted subagent worker for the same window, then write the capture directory. */
async function runProfile(request: DebugRequest, reportsDir: string): Promise<DebugActionOutput> {
	const { seconds } = request;
	const workers =
		existingSubagentWorkerPool()
			?.workers()
			.filter(worker => worker.booted) ?? [];
	const timeoutMs = seconds * 1000 + WORKER_PROFILE_GRACE_MS;
	const names = ["main", ...workers.map(worker => `worker-${worker.threadId}`)];
	const settled = await Promise.allSettled([
		captureCpuProfile(seconds),
		...workers.map(worker =>
			withTimeout(
				worker.link.call("debugProfile", seconds),
				timeoutMs,
				`worker ${worker.threadId} did not return its profile within ${timeoutMs} ms`,
			),
		),
	]);
	const captures = settled.map((result, index): ThreadCapture => ({
		name: names[index] ?? `thread-${index}`,
		result,
	}));
	// File-name-safe UTC timestamp, as report bundles name theirs.
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const dir = path.join(reportsDir, `omp-profile-${process.pid}-${stamp}`);
	await writeProfileCapture(dir, seconds, captures);
	const failed = captures.filter(capture => capture.result.status === "rejected").length;
	const workerText = workers.length === 1 ? "1 worker" : `${workers.length} workers`;
	return {
		path: dir,
		summary: `Profiled main + ${workerText} for ${seconds} s${failed > 0 ? ` (${failed} failed)` : ""}; see ${path.join(dir, "summary.md")}`,
	};
}

/** Write `<name>.cpuprofile` and `<name>.folded` per captured thread and a `summary.md` covering all of them. */
async function writeProfileCapture(dir: string, seconds: number, captures: readonly ThreadCapture[]): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	const summary = [
		"# omp debug profile",
		"",
		`pid ${process.pid}, ${seconds} s window, captured ${new Date().toISOString()}`,
	];
	for (const { name, result } of captures) {
		summary.push("", `## ${name}`, "");
		if (result.status === "rejected") {
			const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
			summary.push(`Capture failed: ${reason}`);
			continue;
		}
		const { data, markdown } = result.value;
		await Bun.write(path.join(dir, `${name}.cpuprofile`), data);
		await Bun.write(path.join(dir, `${name}.folded`), cpuProfileToFolded(data) ?? "");
		summary.push(renderCpuProfile(data) ?? markdown);
	}
	await Bun.write(path.join(dir, "summary.md"), `${summary.join("\n")}\n`);
}

/** The main session's live handle on this thread, when one is registered. */
function mainSession(): AgentSessionHandle | undefined {
	const registry = AgentRegistry.global();
	const ref = registry.get(MAIN_AGENT_ID) ?? registry.list().find(candidate => candidate.kind === "main");
	return ref?.session ?? undefined;
}

/** Bundle inputs for the main session plus every agent's state, as `/debug` builds them from its host. */
async function mainSessionBundleOptions(): Promise<ReportBundleOptions> {
	// The snapshot flushes every live transcript, so it goes before the bundle reads them.
	const agents = await snapshotAgents();
	const session = mainSession();
	if (!session) return { sessionFile: undefined, agents };
	return {
		sessionFile: session.sessionFile,
		settings: { model: session.model?.id, thinkingLevel: session.thinkingLevel },
		agents,
		obfuscator: isLocalAgentSession(session) ? session.obfuscator : undefined,
	};
}

async function runReport(): Promise<DebugActionOutput> {
	const bundle = await createReportBundle(await mainSessionBundleOptions());
	return { path: bundle.path, summary: `Report bundle with ${bundle.files.length} files` };
}

async function runMemory(_request: DebugRequest, reportsDir: string): Promise<DebugActionOutput> {
	const memoryStats = collectMemoryStats();
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const file = path.join(reportsDir, `omp-memory-${process.pid}-${stamp}.json`);
	await fs.mkdir(reportsDir, { recursive: true });
	await Bun.write(file, `${JSON.stringify(memoryStats, null, 2)}\n`);
	const bundle = await createReportBundle({ ...(await mainSessionBundleOptions()), memoryStats });
	const { rss } = memoryStats.process;
	const { heapSize, objectCount } = memoryStats.heap;
	return {
		path: file,
		summary: `rss ${formatBytes(rss)}, JS heap ${formatBytes(heapSize)} (${objectCount} objects); bundle ${bundle.path}`,
	};
}

const DEBUG_ACTION_RUNNERS: Readonly<Record<DebugAction, DebugActionRunner>> = {
	profile: runProfile,
	report: runReport,
	memory: runMemory,
};
