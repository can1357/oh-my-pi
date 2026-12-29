/**
 * Browser-safe ESM shim for the virtual `"bun:jsc"` module.
 * Delegates lazily to `bun.jsc` so importing the shim never touches host-only APIs.
 */
import { bun } from "../index";

/** Serialize a value using `bun.jsc.serialize`. */
export function serialize(
	value: unknown,
	options?: { binaryType?: string },
): Uint8Array | ArrayBuffer | SharedArrayBuffer {
	return bun.jsc.serialize(value, options);
}

/** Deserialize a value using `bun.jsc.deserialize`. */
export function deserialize(value: ArrayBufferLike | ArrayBufferView): unknown {
	return bun.jsc.deserialize(value);
}

/** Return process memory usage through `bun.jsc.memoryUsage`. */
export function memoryUsage(): Record<string, unknown> {
	return bun.jsc.memoryUsage();
}

/** Return JSC heap statistics through `bun.jsc.heapStats`. */
export function heapStats(): Record<string, unknown> {
	return bun.jsc.heapStats();
}

/** Profile a function through `bun.jsc.profile`. */
export function profile(fn: (...args: unknown[]) => unknown, sampleInterval?: number, ...args: unknown[]): unknown {
	return bun.jsc.profile(fn, sampleInterval, ...args);
}

/** Start the JSC sampling profiler through `bun.jsc.startSamplingProfiler`. */
export function startSamplingProfiler(directory?: string, sampleInterval?: number): void {
	bun.jsc.startSamplingProfiler(directory, sampleInterval);
}

/** Read JSC sampling profiler stack traces through `bun.jsc.samplingProfilerStackTraces`. */
export function samplingProfilerStackTraces(): unknown {
	return bun.jsc.samplingProfilerStackTraces();
}
