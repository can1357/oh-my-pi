/**
 * Keeps retained Python kernels from hoarding memory through a long session.
 *
 * At each turn end of its agent session the guard measures every live kernel the session holds:
 * - Above {@link RELEASE_BYTES} with no cell or kernel-tool call for {@link IDLE_TURNS} turns, the kernel clears
 *   the `functools` caches of functions defined in cells, collects garbage and trims its heap, once per idle stretch.
 * - At or above {@link RESET_NOTICE_BYTES}, used or not, the agent is asked to reset the kernel once its state is
 *   no longer needed; asked again whenever the footprint has doubled since.
 *
 * Notices queue until {@link PythonMemoryGuard.takeNotice} hands them to the agent loop.
 */
import { formatBytes, logger, prompt } from "@oh-my-pi/pi-utils";
import noticePrompt from "../../prompts/system/python-memory-notice.md" with { type: "text" };
import type { CustomMessage } from "../../session/messages";
import type { PythonKernelMemory } from "./kernel";

/** Footprint above which an idle kernel releases memory. */
export const RELEASE_BYTES = 2 * 1024 ** 3;
/** Footprint at which the agent is asked to reset the kernel. */
export const RESET_NOTICE_BYTES = 4 * 1024 ** 3;
/** Turn ends without a cell or kernel-tool call after which a kernel counts as idle. */
export const IDLE_TURNS = 5;
/** A release walks the cell namespace and collects garbage; on a large heap that takes seconds. */
const PROBE_TIMEOUT_MS = 30_000;

/** `customType` of the hidden message {@link PythonMemoryGuard.takeNotice} returns. */
export const PYTHON_MEMORY_NOTICE_TYPE = "python-memory-notice";

/** What the guard reads of a retained kernel; {@link PythonKernel} provides it. */
export interface MemoryWatchedKernel {
	readonly uses: number;
	memory(options: { releaseAboveBytes?: number; timeoutMs: number }): Promise<PythonKernelMemory | undefined>;
}

interface KernelWatch {
	/** `uses` at the last turn end. */
	uses: number;
	/** Turn ends since the kernel was last used. */
	idleTurns: number;
	/** Whether this idle stretch already released memory. */
	released: boolean;
	/** Footprint the last reset notice reported; 0 while the kernel is under {@link RESET_NOTICE_BYTES}. */
	noticedBytes: number;
}

interface NoticeEntry {
	released?: { idleTurns: number; caches: number; before: string; after: string };
	reset?: { size: string };
}

/** `previous` advanced by one turn end: a use since then starts a new idle stretch. */
function nextWatch(previous: KernelWatch | undefined, uses: number): KernelWatch {
	if (previous?.uses !== uses) {
		return { uses, idleTurns: 0, released: false, noticedBytes: previous?.noticedBytes ?? 0 };
	}
	previous.idleTurns++;
	return previous;
}

/** Per-session watcher of retained Python kernel memory; `AgentSession` owns one. */
export class PythonMemoryGuard {
	readonly #kernels: () => readonly MemoryWatchedKernel[];
	/** Kernels live at the last turn end; a kernel that stopped being live is dropped with its state. */
	#watches = new Map<MemoryWatchedKernel, KernelWatch>();
	#pending: NoticeEntry[] = [];
	#checking = false;

	/** @param kernels Live kernels the session holds, read at every turn end. */
	constructor(kernels: () => readonly MemoryWatchedKernel[]) {
		this.#kernels = kernels;
	}

	/** Measure every live kernel, releasing or flagging as above. Call at each turn end; never throws. */
	async onTurnEnd(): Promise<void> {
		// A release still running from an earlier turn end skips this one.
		if (this.#checking) return;
		this.#checking = true;
		try {
			const previous = this.#watches;
			this.#watches = new Map();
			for (const kernel of this.#kernels()) {
				const watch = nextWatch(previous.get(kernel), kernel.uses);
				this.#watches.set(kernel, watch);
				try {
					await this.#check(kernel, watch);
				} catch (error) {
					logger.warn("Python kernel memory check failed", { error: String(error) });
				}
			}
		} finally {
			this.#checking = false;
		}
	}

	/** Hidden message carrying the notices queued since the last call, or `undefined` when none are. */
	takeNotice(): CustomMessage | undefined {
		if (this.#pending.length === 0) return undefined;
		const entries = this.#pending;
		this.#pending = [];
		return {
			role: "custom",
			customType: PYTHON_MEMORY_NOTICE_TYPE,
			content: prompt.render(noticePrompt, { entries }).trim(),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
	}

	async #check(kernel: MemoryWatchedKernel, watch: KernelWatch): Promise<void> {
		const release = !watch.released && watch.idleTurns >= IDLE_TURNS;
		const memory = await kernel.memory({
			releaseAboveBytes: release ? RELEASE_BYTES : undefined,
			timeoutMs: PROBE_TIMEOUT_MS,
		});
		if (!memory) return;

		const entry: NoticeEntry = {};
		if (memory.released) {
			watch.released = true;
			logger.debug("Released idle Python kernel memory", {
				caches: memory.released.caches,
				before: memory.footprintBytes,
				after: memory.released.footprintBytes,
			});
			// Garbage collection alone changes nothing the agent can observe; cleared caches do.
			if (memory.released.caches > 0) {
				entry.released = {
					idleTurns: watch.idleTurns,
					caches: memory.released.caches,
					before: formatBytes(memory.footprintBytes),
					after: formatBytes(memory.released.footprintBytes),
				};
			}
		}
		const footprint = memory.released?.footprintBytes ?? memory.footprintBytes;
		if (footprint < RESET_NOTICE_BYTES) {
			watch.noticedBytes = 0;
		} else if (watch.noticedBytes === 0 || footprint >= 2 * watch.noticedBytes) {
			watch.noticedBytes = footprint;
			entry.reset = { size: formatBytes(footprint) };
		}
		if (entry.released || entry.reset) this.#pending.push(entry);
	}
}
