/**
 * Announces a checkout that just became conflicted: one notice per conflicted
 * episode, fired on the transition from no unresolved path to some.
 */
import * as fs from "node:fs/promises";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { prompt } from "@oh-my-pi/pi-utils";
import { continueCommand, describeOperation } from "../tools/conflict-region";
import type { UnmergedKind } from "../tools/conflict-region";
import mergeConflictsNoticeTemplate from "../prompts/system/merge-conflicts-notice.md" with { type: "text" };

export const MERGE_CONFLICTS_NOTICE_TYPE = "merge-conflicts-notice";

/** The kinds summary the inventory and the notice share. */
function kindsSummary(kinds: ReadonlyMap<UnmergedKind, number>): string {
	const parts: string[] = [];
	const push = (label: string, list: readonly UnmergedKind[]) => {
		const total = list.reduce((sum, kind) => sum + (kinds.get(kind) ?? 0), 0);
		if (total > 0) parts.push(`${total} ${label}`);
	};
	push("content", ["content"]);
	push("add/add", ["add-add"]);
	push("modify/delete", ["deleted-by-us", "deleted-by-them"]);
	if (parts.length === 0) return "";
	return parts.join(", ");
}

export class MergeConflictWatcher {
	#stamp: string | undefined;
	/** Identity of the announced conflict stop: operation, progress, and paths. */
	#announced: string | undefined;

	constructor(readonly cwd: () => string | undefined) {}

	/** Notice text when the checkout just gained unresolved paths; resets once
	 * they are all gone. The index file's stamp gates the repository read, so
	 * the steady-state cost after the first look is one `stat`. */
	async check(signal?: AbortSignal): Promise<string | undefined> {
		const cwd = this.cwd();
		if (!cwd) return undefined;
		const repo = vcs.git(cwd);
		if (!repo) return undefined;
		const stat = await fs.stat(`${repo.info().gitDir}/index`).catch(error => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		});
		if (!stat) return undefined;
		const stamp = `${stat.mtimeMs}:${stat.size}`;
		if (stamp === this.#stamp) return undefined;
		this.#stamp = stamp;
		const state = await repo.mergeState(signal);
		const unresolved = state.entries.length + state.nonUtf8Paths;
		if (unresolved === 0) {
			this.#announced = undefined;
			return undefined;
		}
		// A rebase that stops on the next commit without any clean interval in
		// between is a new stop, not the same one: identity includes the
		// operation, its progress, and the paths it stopped on.
		const identity = [
			state.operation ?? "",
			state.applied ?? "",
			state.total ?? "",
			...state.entries.map(entry => `${entry.path}:${entry.kind}`),
			state.nonUtf8Paths,
		].join("\u0000");
		if (identity === this.#announced) return undefined;
		this.#announced = identity;
		const kinds = new Map<UnmergedKind, number>();
		for (const entry of state.entries) {
			const kind = entry.kind as UnmergedKind;
			kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
		}
		return prompt
			.render(mergeConflictsNoticeTemplate, {
				operation: describeOperation(state.operation),
				count: unresolved,
				listed: state.entries.length > 0,
				nonUtf8Paths: state.nonUtf8Paths,
				kinds: kindsSummary(kinds),
				ours: state.ours,
				theirs: state.theirs,
				continueCommand: continueCommand(state.operation),
			})
			.trim();
	}
}
