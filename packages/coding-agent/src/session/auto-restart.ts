import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isExecutable } from "@oh-my-pi/pi-utils";
import { resolveRestartCmd } from "../subprocess/worker-client";

/** Optional additional artifact path for a wrapper or package manager to monitor. */
export const AUTO_RESTART_WATCH_PATH_ENV = "OMP_AUTO_RESTART_WATCH_PATH";

export async function fingerprintExecutable(pathname: string): Promise<string | undefined> {
	try {
		const stat = await fs.stat(pathname);
		if (!stat.isFile() || stat.size === 0) return undefined;
		return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.mode}`;
	} catch {
		return undefined;
	}
}

export interface ExecutableUpdateMonitorOptions {
	command?: string[];
	watchPath?: string;
	isEnabled: () => boolean;
	canRestart: () => boolean;
	onUpdate: () => void;
	snapshot?: (pathname: string) => Promise<string | undefined>;
	intervalMs?: number;
}

/** Wait for two matching snapshots and a quiet session before waking the input loop. */
export class ExecutableUpdateMonitor {
	readonly command: string[];
	readonly #paths: readonly string[];
	readonly #isEnabled: () => boolean;
	readonly #canRestart: () => boolean;
	readonly #onUpdate: () => void;
	readonly #snapshot: (pathname: string) => Promise<string | undefined>;
	readonly #intervalMs: number;
	#baseline: readonly (string | undefined)[] | undefined;
	#candidate: readonly (string | undefined)[] | undefined;
	#timer: NodeJS.Timeout | undefined;
	#polling = false;
	#updatePending = false;

	constructor(options: ExecutableUpdateMonitorOptions) {
		// Keep the launcher's spelling. Its old symlink target may disappear during an upgrade.
		this.command = options.command ?? resolveRestartCmd();
		const extra = options.watchPath;
		this.#paths =
			extra && path.isAbsolute(extra) && !this.command.includes(extra) ? [...this.command, extra] : this.command;
		this.#isEnabled = options.isEnabled;
		this.#canRestart = options.canRestart;
		this.#onUpdate = options.onUpdate;
		this.#snapshot = options.snapshot ?? fingerprintExecutable;
		this.#intervalMs = options.intervalMs ?? 1_000;
	}

	get updatePending(): boolean {
		return this.#updatePending;
	}

	async prime(): Promise<void> {
		if (!this.#isEnabled() || this.#paths.length === 0) return;
		this.#baseline = await this.#capture();
		this.#candidate = undefined;
	}

	start(): void {
		if (this.#timer || this.#updatePending || this.#paths.length === 0) return;
		this.#timer = setInterval(() => void this.poll(), this.#intervalMs);
		this.#timer.unref();
	}

	stop(): void {
		if (this.#timer) clearInterval(this.#timer);
		this.#timer = undefined;
	}

	async poll(): Promise<void> {
		if (this.#polling || this.#updatePending) return;
		this.#polling = true;
		try {
			if (!this.#isEnabled()) {
				this.#baseline = undefined;
				this.#candidate = undefined;
				return;
			}
			const next = await this.#capture();
			const baseline = this.#baseline;
			if (!baseline) {
				this.#baseline = next;
				return;
			}
			// Only the command is required. Removing an optional watch file alone is not an update.
			if (
				this.command.some((_, i) => next[i] === undefined) ||
				!next.some((value, i) => value !== undefined && value !== baseline[i])
			) {
				this.#candidate = undefined;
				return;
			}
			if (!sameFingerprintSet(next, this.#candidate)) {
				this.#candidate = next;
				return;
			}
			if (!this.ready) return;
			this.#updatePending = true;
			this.stop();
			this.#onUpdate();
		} finally {
			this.#polling = false;
		}
	}

	/** Check synchronously before claiming the close, so no new submission can slip in. */
	get ready(): boolean {
		return this.#isEnabled() && this.#canRestart() && isExecutable(this.command[0]);
	}

	async revalidate(): Promise<boolean> {
		return this.#updatePending && sameFingerprintSet(await this.#capture(), this.#candidate);
	}

	defer(): void {
		this.#updatePending = false;
		this.#candidate = undefined;
		if (!this.#isEnabled()) this.#baseline = undefined;
		this.start();
	}

	async #capture(): Promise<readonly (string | undefined)[]> {
		return await Promise.all(this.#paths.map(pathname => this.#snapshot(pathname)));
	}
}

function sameFingerprintSet(
	left: readonly (string | undefined)[] | undefined,
	right: readonly (string | undefined)[] | undefined,
): boolean {
	return (
		left !== undefined &&
		right !== undefined &&
		left.length === right.length &&
		left.every((value, index) => value === right[index])
	);
}
