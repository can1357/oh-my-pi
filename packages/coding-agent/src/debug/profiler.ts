/**
 * CPU profiling and aggregate memory statistics for debug reports.
 */

import { type HeapStats, heapStats } from "bun:jsc";
import type { Profiler } from "node:inspector";
import { holdLoopSampling } from "@oh-my-pi/pi-tui/diag/loop-sampler";
import { isRegExpFrame, REGEXP_FRAME } from "../utils/cpuprofile";

export interface CpuProfile {
	data: string;
	markdown: string;
}

export interface ProfilerSession {
	/** Stop profiling and return the profile data */
	stop(): Promise<CpuProfile>;
}

/** V8 CPU Profile node structure */
interface CpuProfileNode {
	id: number;
	callFrame?: {
		functionName?: string;
		url?: string;
		lineNumber?: number;
	};
	hitCount?: number;
	children?: number[];
}

/** V8 CPU Profile structure */
interface CpuProfileData {
	nodes?: CpuProfileNode[];
	samples?: number[];
	timeDeltas?: number[];
	startTime?: number;
	endTime?: number;
}

/** Inspector sampling interval of debug profiles, in microseconds. */
const DEBUG_SAMPLING_INTERVAL_US = 100;

/** A running inspector profile of the calling thread. */
export interface InspectorProfileSession {
	/** Stop profiling; idle stretches come back charged to an `(idle)` node. */
	stop(): Promise<Profiler.Profile>;
}

/**
 * Charge the idle stretches of `profile` to an `(idle)` node, in place.
 *
 * Bun's inspector samples only while JS runs and records no idle samples, so
 * the gap before the sample that ends an idle stretch reads as that sample's
 * time (or, in viewers that charge a delta to the sample opening it, the one
 * before). Two `(idle)` samples now bound every gap longer than
 * `maxRunningGapUs`, so either convention charges the gap to idle.
 */
function markIdleGaps(profile: Profiler.Profile, intervalUs: number, maxRunningGapUs: number): void {
	const { samples, timeDeltas } = profile;
	const root = profile.nodes[0];
	if (!samples || !timeDeltas || !root) return;
	const idleId = profile.nodes.reduce((max, node) => Math.max(max, node.id), 0) + 1;
	const outSamples: number[] = [];
	const outDeltas: number[] = [];
	let idleHits = 0;
	for (let i = 0; i < samples.length; i++) {
		const delta = timeDeltas[i] ?? 0;
		if (delta > maxRunningGapUs) {
			outSamples.push(idleId, idleId, samples[i]!);
			outDeltas.push(intervalUs, delta - 2 * intervalUs, intervalUs);
			idleHits += 2;
		} else {
			outSamples.push(samples[i]!);
			outDeltas.push(delta);
		}
	}
	if (idleHits === 0) return;
	profile.nodes.push({
		id: idleId,
		callFrame: { functionName: "(idle)", scriptId: "0", url: "", lineNumber: -1, columnNumber: -1 },
		hitCount: idleHits,
		children: [],
	});
	(root.children ??= []).push(idleId);
	profile.samples = outSamples;
	profile.timeDeltas = outDeltas;
}

/**
 * Format CPU profile data as markdown for LLM analysis.
 * Extracts top functions by self time and call counts.
 */
function formatProfileAsMarkdown(profileJson: string): string {
	try {
		const profile = JSON.parse(profileJson) as CpuProfileData;
		const nodes = profile.nodes ?? [];

		interface NodeInfo {
			id: number;
			functionName: string;
			url: string;
			lineNumber: number;
			selfTime: number;
			hitCount: number;
		}

		const nodeMap = new Map<number, NodeInfo>();
		for (const node of nodes) {
			nodeMap.set(node.id, {
				id: node.id,
				functionName: node.callFrame?.functionName ?? "(anonymous)",
				url: node.callFrame?.url ?? "",
				lineNumber: node.callFrame?.lineNumber ?? 0,
				selfTime: 0,
				hitCount: node.hitCount ?? 0,
			});
		}

		// Distribute sample times to nodes
		const samples = profile.samples ?? [];
		const timeDeltas = profile.timeDeltas ?? [];
		for (let i = 0; i < samples.length; i++) {
			const nodeId = samples[i];
			const info = nodeId !== undefined ? nodeMap.get(nodeId) : undefined;
			const delta = timeDeltas[i] ?? 0;
			if (info) {
				info.selfTime += delta;
			}
		}

		// Sort by self time and get top functions
		const sorted = Array.from(nodeMap.values())
			.filter(n => n.selfTime > 0 && n.functionName !== "(root)" && n.functionName !== "(idle)")
			.sort((a, b) => b.selfTime - a.selfTime)
			.slice(0, 30);

		if (sorted.length === 0) {
			return "# CPU Profile Summary\n\nNo significant CPU activity recorded.";
		}

		const totalTime = sorted.reduce((sum, n) => sum + n.selfTime, 0);

		const lines = ["# CPU Profile Summary", ""];
		lines.push(`Total profiled time: ${(totalTime / 1000).toFixed(1)}ms`);
		lines.push("");
		lines.push("## Top Functions by Self Time");
		lines.push("");
		lines.push("| Function | Self Time (ms) | % | Location |");
		lines.push("|----------|----------------|---|----------|");

		for (const node of sorted) {
			const selfMs = (node.selfTime / 1000).toFixed(1);
			const pct = ((node.selfTime / totalTime) * 100).toFixed(1);
			const location = node.url ? `${node.url}:${node.lineNumber}` : "-";
			lines.push(`| ${node.functionName} | ${selfMs} | ${pct}% | ${location} |`);
		}

		return lines.join("\n");
	} catch {
		return "# CPU Profile Summary\n\nFailed to parse profile data.";
	}
}

/**
 * Start CPU profiling.
 * Returns a session that can be stopped to get the profile data.
 */
export async function startCpuProfile(): Promise<ProfilerSession> {
	const v8 = await import("node:v8");
	try {
		// Enables `%GetOptimizationStatus` and friends when V8 natives are needed
		// for ad-hoc profiling. Best-effort: Bun does not implement
		// `setFlagsFromString` (oven-sh/bun#1702) but the CPU profiler itself
		// works without it, so swallow the error and continue.
		v8.setFlagsFromString("--allow-natives-syntax");
	} catch {}

	// Default CDP interval is 1ms, which mis-attributes await-resumption samples
	// to the line after `await` (one sparse sample inherits the entire wait). 100µs
	// scatters samples enough to keep CPU vs. async-wait attribution honest.
	const session = await startInspectorProfile(DEBUG_SAMPLING_INTERVAL_US, 10 * DEBUG_SAMPLING_INTERVAL_US);
	return {
		async stop(): Promise<CpuProfile> {
			const data = JSON.stringify(await session.stop(), null, 2);
			return { data, markdown: formatProfileAsMarkdown(data) };
		},
	};
}

/**
 * Profile this thread's VM through the inspector, sampling every `intervalUs`.
 * Gaps between samples longer than `maxRunningGapUs` count as idle (see {@link markIdleGaps}).
 */
export async function startInspectorProfile(
	intervalUs: number,
	maxRunningGapUs: number,
): Promise<InspectorProfileSession> {
	// Lazy: keeps node:inspector out of every graph that imports this module but never profiles.
	const { Session } = await import("node:inspector/promises");
	const session = new Session();
	session.connect();

	// The inspector profiler shares JSC's sampler with the loop watchdog's;
	// hold it so watchdog drains don't steal this profile's samples.
	const release = holdLoopSampling();
	try {
		await session.post("Profiler.enable");
		await session.post("Profiler.setSamplingInterval", { interval: intervalUs });
		await session.post("Profiler.start");
	} catch (err) {
		session.disconnect();
		release();
		throw err;
	}

	return {
		async stop(): Promise<Profiler.Profile> {
			try {
				const { profile } = await session.post("Profiler.stop");
				await session.post("Profiler.disable");
				markIdleGaps(profile, intervalUs, maxRunningGapUs);
				// Profiles get written to report bundles and capture dirs: no RegExp source may leave here.
				for (const node of profile.nodes) {
					if (isRegExpFrame(node.callFrame)) node.callFrame.functionName = REGEXP_FRAME;
				}
				return profile;
			} finally {
				session.disconnect();
				release();
			}
		},
	};
}

/** Profile this thread's VM for `seconds`, then stop and return the profile. */
export async function captureCpuProfile(seconds: number): Promise<CpuProfile> {
	const session = await startCpuProfile();
	await Bun.sleep(seconds * 1000);
	return session.stop();
}

/** Numeric-only process and heap statistics for memory reports, without heap contents. */
export interface MemoryStats {
	process: NodeJS.MemoryUsage;
	heap: Pick<
		HeapStats,
		| "heapSize"
		| "heapCapacity"
		| "extraMemorySize"
		| "objectCount"
		| "protectedObjectCount"
		| "globalObjectCount"
		| "protectedGlobalObjectCount"
	>;
}

/** Collect post-GC memory counters for reports without capturing credentials or other live strings. */
export function collectMemoryStats(): MemoryStats {
	Bun.gc(true);
	const heap = heapStats();

	// Never serialize a heap snapshot or runtime-derived type names: both can contain secrets.
	return {
		process: process.memoryUsage(),
		heap: {
			heapSize: heap.heapSize,
			heapCapacity: heap.heapCapacity,
			extraMemorySize: heap.extraMemorySize,
			objectCount: heap.objectCount,
			protectedObjectCount: heap.protectedObjectCount,
			globalObjectCount: heap.globalObjectCount,
			protectedGlobalObjectCount: heap.protectedGlobalObjectCount,
		},
	};
}
