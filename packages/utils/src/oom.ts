/**
 * Make a child the out-of-memory killer's first pick (Linux), as the native shell does for every program it
 * spawns (`crates/builtins/src/oom.rs`): under a memory limit the kernel kills the single process of highest
 * badness, and a host holding a whole session can outweigh the child that ran the memory out. At the maximum
 * adjustment any child with memory of its own outranks the host at the default 0; its descendants inherit it.
 * Raising needs no privilege; the host's own score is never changed.
 */
import * as fs from "node:fs";

/** The `oom_score_adj` of the processes omp spawns for model work. */
export const CHILD_OOM_SCORE_ADJ = 1000;

/**
 * Raise the `oom_score_adj` of child `pid`, right after its spawn: the child is still starting up, before it
 * allocates or forks anything sizable. A no-op off Linux; failures (the child already exited, no `/proc`) are
 * ignored.
 */
export function raiseOomScore(pid: number | undefined): void {
	if (process.platform !== "linux" || !pid) return;
	try {
		fs.writeFileSync(`/proc/${pid}/oom_score_adj`, String(CHILD_OOM_SCORE_ADJ));
	} catch {
		// Best effort: the child keeps the host's score.
	}
}
