/**
 * What one bash run did through the embedded shell's filesystem.
 *
 * The shell's filesystem reports each escalation of the run's work
 * (`ShellFilesystem.onAccess`: read, then write, then execute) and each file
 * its builtins, redirections and Python changed (`onFileChange`). {@link BashRunAccess}
 * folds both into the result's `access` and `changes` ({@link FileChanges}).
 */
import type { ToolTier } from "@oh-my-pi/pi-agent-core";
import type { ShellAccess, ShellFileChange } from "@oh-my-pi/pi-natives";
import { shellChangeSnapshots } from "../commit/selective/journal";
import type { BashAccess } from "./details/bash";
import { FileChanges } from "./file-changes";
import type { ToolCommandDispatch } from "./tool-commands";

const ACCESS_RANK: Readonly<Record<BashAccess, number>> = { read: 1, write: 2, execute: 3 };

/** The work a tool command run inside bash stands for, by the tier it was approved at. */
const TIER_ACCESS: Readonly<Record<ToolTier, BashAccess>> = { read: "read", write: "write", exec: "execute" };

/** The more consequential of `current` and `next`; `undefined` is no access. */
export function escalateAccess(current: BashAccess | undefined, next: BashAccess | undefined): BashAccess | undefined {
	if (next === undefined) return current;
	if (current === undefined) return next;
	return ACCESS_RANK[next] > ACCESS_RANK[current] ? next : current;
}

/** The access and file changes of one bash run, as its shell filesystem reports them. */
export class BashRunAccess {
	#access: BashAccess | undefined;
	readonly #changes = new FileChanges();

	/** The run's work escalated to `access`. */
	note(access: ShellAccess | BashAccess): void {
		this.#access = escalateAccess(this.#access, access);
	}

	/** The run changed a file. */
	change(change: ShellFileChange): void {
		this.#changes.add(shellChangeSnapshots(change));
	}

	/** `details.access` so far, raised by the tiers of the tool commands the run executed. */
	access(toolCommands: readonly ToolCommandDispatch[] = []): { access?: BashAccess } {
		let access = this.#access;
		for (const dispatch of toolCommands) {
			if (dispatch.mode === "execute" && dispatch.tier) access = escalateAccess(access, TIER_ACCESS[dispatch.tier]);
		}
		return access ? { access } : {};
	}

	/** `details.access`, `details.changes` and `details.changesOmitted` of the settled run. */
	async details(toolCommands: readonly ToolCommandDispatch[] = []): Promise<{
		access?: BashAccess;
		changes?: ToolCommandDispatch[];
		changesOmitted?: number;
	}> {
		const summary = await this.#changes.collect();
		return { ...this.access(toolCommands), ...summary };
	}
}
