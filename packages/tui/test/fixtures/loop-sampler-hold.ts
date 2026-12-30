/**
 * Scenarios for the `holdLoopSampling` tests in loop-watchdog.test.ts. The JSC profiler and the
 * sampler counts are process-wide, so each scenario runs in a fresh process:
 * `bun loop-sampler-hold.ts <scenario>` prints its observations as JSON.
 */
import * as jsc from "bun:jsc";
import { spyOn } from "bun:test";
import { Session } from "node:inspector/promises";
import { createJscLoopSampler, holdLoopSampling, type LoopSampler } from "@oh-my-pi/pi-tui/diag/loop-sampler";

function newSampler(): LoopSampler {
	const sampler = createJscLoopSampler();
	if (!sampler) throw new Error("loop sampling is disabled in this process");
	return sampler;
}

function burn(ms: number): void {
	const end = performance.now() + ms;
	let acc = 0;
	while (performance.now() < end) acc += Math.sqrt(acc + 1);
}

// The next two keep their own loops rather than calling `burn`, so that their own frames are on
// the stack in every sample the inspector takes.

/** Burns the JS thread for 150 ms while a sampler runs under a held profile. */
function blockWhileSamplerRuns(): number {
	const end = performance.now() + 150;
	let acc = 0;
	while (performance.now() < end) acc += Math.sqrt(acc + 1);
	return acc;
}

/** Burns the JS thread for 150 ms after the last sampler stopped under a held profile. */
function blockAfterSamplerStops(): number {
	const end = performance.now() + 150;
	let acc = 0;
	while (performance.now() < end) acc += Math.sqrt(acc + 1);
	return acc;
}

/** Burns 10 ms slices until the sampler returns samples; bounded, so a profiler that never records fails. */
function samplerRecords(sampler: LoopSampler): boolean {
	for (let i = 0; i < 100; i++) {
		burn(10);
		if (sampler.drain().length > 0) return true;
	}
	return false;
}

/** Clears the profiler's buffer, burns 300 ms and counts what it recorded meanwhile. */
function samplesIn300ms(): number {
	jsc.samplingProfilerStackTraces();
	burn(300);
	return jsc.samplingProfilerStackTraces().traces.length;
}

type NativeCall = "restart" | "clear" | "pause";

/** Releases the last hold while `failing` throws, recording every profiler call the release makes. */
function releaseWithFailing(failing: NativeCall) {
	const sampler = newSampler();
	sampler.start();
	const release = holdLoopSampling();
	// A stop under the hold makes the release pause; a running sampler makes it restart and clear.
	if (failing === "pause") sampler.stop();
	const calls: NativeCall[] = [];
	const record = (call: NativeCall) => {
		calls.push(call);
		if (call === failing) throw new Error(`${call} failed`);
	};
	const { startSamplingProfiler, samplingProfilerStackTraces, profile } = jsc;
	const spies = [
		spyOn(jsc, "startSamplingProfiler").mockImplementation((...args) => {
			record("restart");
			return startSamplingProfiler(...args);
		}),
		spyOn(jsc, "samplingProfilerStackTraces").mockImplementation(() => {
			record("clear");
			return samplingProfilerStackTraces();
		}),
		spyOn(jsc, "profile").mockImplementation((...args) => {
			record("pause");
			return profile(...args);
		}),
	];
	let releaseThrew = false;
	try {
		release();
	} catch {
		releaseThrew = true;
	}
	for (const spy of spies) spy.mockRestore();
	sampler.stop();
	return { releaseThrew, calls };
}

const scenarios: Record<string, () => unknown> = {
	async "inspector-profile"() {
		const start = spyOn(jsc, "startSamplingProfiler");
		const pause = spyOn(jsc, "profile");
		const session = new Session();
		session.connect();
		const release = holdLoopSampling();
		await session.post("Profiler.enable");
		await session.post("Profiler.setSamplingInterval", { interval: 1000 });
		await session.post("Profiler.start");
		const sampler = newSampler();
		sampler.start();
		blockWhileSamplerRuns();
		sampler.stop();
		blockAfterSamplerStops();
		const callsWhileHeld = [start.mock.calls.length, pause.mock.calls.length];
		const { profile } = await session.post("Profiler.stop");
		session.disconnect();
		release();
		const names = new Set(profile.nodes.map(node => node.callFrame.functionName));
		const named = ["blockWhileSamplerRuns", "blockAfterSamplerStops"].filter(name => names.has(name));
		return { callsWhileHeld, named };
	},

	"nested-holds"() {
		const start = spyOn(jsc, "startSamplingProfiler");
		const reads = spyOn(jsc, "samplingProfilerStackTraces");
		const sampler = newSampler();
		const first = holdLoopSampling();
		const second = holdLoopSampling();
		sampler.start();
		first();
		first();
		sampler.drain();
		sampler.discard();
		const callsWhileHeld = [start.mock.calls.length, reads.mock.calls.length];
		second();
		const callsAfterRelease = [start.mock.calls.length, reads.mock.calls.length];
		const intervalUs = start.mock.calls[0]?.[1];
		const sampled = samplerRecords(sampler);
		sampler.stop();
		return { callsWhileHeld, callsAfterRelease, intervalUs, sampled };
	},

	"deferred-pause"() {
		const sampler = newSampler();
		sampler.start();
		const pause = spyOn(jsc, "profile");
		const release = holdLoopSampling();
		const nested = holdLoopSampling();
		sampler.stop();
		// Only the final release pauses: an inner one leaves the profile running for the outer holder.
		nested();
		const pausesWhileHeld = pause.mock.calls.length;
		release();
		const pausesAtRelease = pause.mock.calls.length - pausesWhileHeld;
		const samplesAfterRelease = samplesIn300ms();
		// The deferred pause belongs to that hold: a later hold with no sampler has nothing to pause.
		const pausesBefore = pause.mock.calls.length;
		holdLoopSampling()();
		const pausesAtLaterRelease = pause.mock.calls.length - pausesBefore;
		return { pausesWhileHeld, pausesAtRelease, samplesAfterRelease, pausesAtLaterRelease };
	},

	"stop-and-start-under-hold"() {
		const sampler = newSampler();
		sampler.start();
		const start = spyOn(jsc, "startSamplingProfiler");
		const pause = spyOn(jsc, "profile");
		const release = holdLoopSampling();
		sampler.stop();
		sampler.start();
		const callsWhileHeld = [start.mock.calls.length, pause.mock.calls.length];
		release();
		const callsAtRelease = [start.mock.calls.length, pause.mock.calls.length];
		const sampled = samplerRecords(sampler);
		sampler.stop();
		return { callsWhileHeld, callsAtRelease, sampled };
	},

	"release-fault-pause": () => releaseWithFailing("pause"),
	"release-fault-restart": () => releaseWithFailing("restart"),
	"release-fault-clear": () => releaseWithFailing("clear"),
};

const name = process.argv[2] ?? "";
const scenario = Object.hasOwn(scenarios, name) ? scenarios[name] : undefined;
if (!scenario) throw new Error(`unknown scenario: ${name}`);
process.stdout.write(JSON.stringify(await scenario()));
