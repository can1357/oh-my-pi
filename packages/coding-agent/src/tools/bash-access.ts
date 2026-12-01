/**
 * What one bash run did through the embedded shell's filesystem.
 *
 * The shell's filesystem reports each escalation of the run's work
 * (`ShellFilesystem.onAccess`: read, then write, then execute) and each file
 * its builtins and redirections changed (`onFileChange`). {@link BashRunAccess}
 * folds both into the result's `access` and `changes`: every changed file as
 * the tool that would have made the change shows it, an `edit` diff for a file
 * that existed before the run, a `write` of the content for one it created.
 */
import type { ToolTier } from "@oh-my-pi/pi-agent-core";
import { editDiffString, type ShellAccess, type ShellFileChange } from "@oh-my-pi/pi-natives";
import { shellChangeSnapshots } from "../commit/selective/journal";
import { normalizeToLF, stripBom } from "../edit/normalize";
import type { BashAccess } from "./details/bash";
import type { EditToolDetails } from "./details/edit";
import type { WriteToolDetails } from "./details/write";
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

/**
 * One changed file as the card of the tool that would have made the change: `before` `null` (the
 * file did not exist) is a `write` of `after`; otherwise an `edit` with the diff from `before` to
 * `after`, a delete when `after` is `null`.
 */
export function fileChangeDispatch(path: string, before: string | null, after: string | null): ToolCommandDispatch {
	if (before === null) {
		const inner: WriteToolDetails = { resolvedPath: path };
		return { tool: "write", mode: "execute", exitCode: 0, args: { path, content: after ?? "" }, inner };
	}
	// Compared as the edit tool compares: LF line ends, no BOM.
	const { diff, firstChangedLine } = editDiffString(
		normalizeToLF(stripBom(before).text),
		after === null ? "" : normalizeToLF(stripBom(after).text),
		path,
	);
	const deleted = after === null ? ({ op: "delete" } as const) : {};
	const inner: EditToolDetails = { diff, firstChangedLine, path, ...deleted };
	return { tool: "edit", mode: "execute", exitCode: 0, args: { path, ...deleted }, inner };
}

/** The access and file changes of one bash run, as its shell filesystem reports them. */
export class BashRunAccess {
	#access: BashAccess | undefined;
	/** Changed files by path: what each held before the run first changed it, and after its last change. */
	#changes = new Map<string, { before: string | null; after: string | null }>();

	/** The run's work escalated to `access`. */
	note(access: ShellAccess | BashAccess): void {
		this.#access = escalateAccess(this.#access, access);
	}

	/** The run changed a file. */
	change(change: ShellFileChange): void {
		const { path, before, after } = shellChangeSnapshots(change);
		const earlier = this.#changes.get(path);
		this.#changes.set(path, { before: earlier ? earlier.before : before, after });
	}

	/** `details.access` so far, raised by the tiers of the tool commands the run executed. */
	access(toolCommands: readonly ToolCommandDispatch[] = []): { access?: BashAccess } {
		let access = this.#access;
		for (const dispatch of toolCommands) {
			if (dispatch.mode === "execute" && dispatch.tier) access = escalateAccess(access, TIER_ACCESS[dispatch.tier]);
		}
		return access ? { access } : {};
	}

	/** `details.access` and `details.changes` of the settled run. */
	details(toolCommands: readonly ToolCommandDispatch[] = []): {
		access?: BashAccess;
		changes?: ToolCommandDispatch[];
	} {
		const changes: ToolCommandDispatch[] = [];
		for (const [path, { before, after }] of this.#changes) {
			// Changed and changed back within the run: nothing to show.
			if (before !== after) changes.push(fileChangeDispatch(path, before, after));
		}
		return { ...this.access(toolCommands), ...(changes.length > 0 ? { changes } : {}) };
	}
}
