/**
 * Worktrees in use by each session tree, across subagent worker links.
 *
 * Every thread has its own `CommitWatch` per change journal, and a run only looks at the worktrees its thread's watch
 * knows. So each thread tells the others when a session starts to use one: a worker tells main, whose watch passes
 * on what it did not know. Both directions share the link with the calls and results of tools, so a thread knows
 * the worktrees another one used before a call or result from there reaches it.
 */
import { CommitWatch, type UsedWorktree } from "../../commit/selective/commit-records";
import type { ThreadService } from "../services";
import { ignoreSettle, PeerCleanups } from "./support";

const SERVICE_NAME = "commit-records";

/** Boot globals of {@link commitRecordsThreadService}. */
export interface CommitRecordsGlobals {
	/** Subscribe `listener` to the worktrees in use until the worker exits; answers those in use now. */
	readonly watchUsed: (listener: (used: UsedWorktree) => unknown) => UsedWorktree[] | Promise<UsedWorktree[]>;
	/** Tell main of a worktree in use on the worker. */
	readonly use: (used: UsedWorktree) => unknown;
}

function isCommitRecordsGlobals(value: unknown): value is CommitRecordsGlobals {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof Reflect.get(value, "watchUsed") === "function" &&
		typeof Reflect.get(value, "use") === "function"
	);
}

/** Subscriptions of workers to main's watches. */
const subscriptions = new PeerCleanups(SERVICE_NAME);

/** Keeps the worktrees each thread watches for commits the same; see the module doc. */
export const commitRecordsThreadService: ThreadService = {
	name: SERVICE_NAME,

	globals(peer): CommitRecordsGlobals {
		return {
			watchUsed: listener => {
				subscriptions.track(
					peer.threadId,
					CommitWatch.onUse(used => ignoreSettle(listener(used))),
				);
				return CommitWatch.used();
			},
			use: used => CommitWatch.use(used),
		};
	},

	onWorkerExit: peer => subscriptions.release(peer.threadId),

	async boot(globals: unknown): Promise<void> {
		if (!isCommitRecordsGlobals(globals)) throw new Error("commit records service: malformed boot globals");
		CommitWatch.onUse(used => ignoreSettle(globals.use(used)));
		for (const used of await globals.watchUsed(used => CommitWatch.use(used))) CommitWatch.use(used);
	},
};
