/**
 * Background CPU sampling (`dev.perfSampling`): what crosses threads and what one WAL line holds.
 *
 * The main thread's scheduler (`./sampler`) opens sampling windows; every thread of the process
 * profiles itself for the window (`./capture`), worker threads through `./thread-listener`. The
 * main thread appends each thread's {@link PerfWindow} to the process WAL (`./wal`), which the
 * daemon's `perf` module drains into `perf.db` (`./aggregate`).
 */

/** In-process `BroadcastChannel` joining the main thread's scheduler and every worker thread. */
export const PERF_CHANNEL = "omp-perf-sampling";

/** Stack key that sums the stacks a window dropped past its cap. */
export const OTHER_STACK = "(other)";

/** Messages on {@link PERF_CHANNEL}. */
export type PerfChannelMessage =
	/** Profile this thread for `ms`, then post its window. */
	| { t: "start"; id: string; ms: number }
	/** End window `id` early; the partial window is still posted. */
	| { t: "stop"; id: string }
	/** A worker thread's finished window, for the main thread to record. */
	| { t: "window"; window: PerfWindow };

/** One uninterrupted busy stretch of a thread long enough to be felt (stutter, or a freeze when long). */
export interface PerfStall {
	/** Epoch ms the stretch began. */
	at: number;
	ms: number;
	/** Innermost source frame of {@link stack}; the bare innermost frame when it has no source. */
	cause: string;
	/** Folded stack (`outer;…;inner`) that held the most of the stretch. */
	stack: string;
}

/** One thread's sampling window: one line of the process WAL. */
export interface PerfWindow {
	v: 1;
	pid: number;
	/** `main`, or the worker's CLI selector without `__omp_worker_` (`subagent`, `js_eval`, …). */
	thread: string;
	/** omp version of the sampled process. */
	build: string;
	/** Epoch ms the window began. */
	at: number;
	wallMs: number;
	/** Time the thread ran JS (or native code JS called) during the window. */
	busyMs: number;
	/** Folded stack (`outer;…;inner`) → on-CPU self µs; the lightest stacks are summed under {@link OTHER_STACK}. */
	stacks: Record<string, number>;
	stalls: PerfStall[];
	/**
	 * Frame labels in {@link stacks} and {@link stalls} that name omp's own code, its dependencies or
	 * the runtime: the only ones a digest (`./digest`) may name. Decided at capture, where a frame's
	 * full URL is known. Absent in windows of older builds.
	 */
	app?: string[];
}
