import { RecordedSessionChanges } from "./session-changes";

/** One file a group changed, compared between the two ends of the scope that listed it. */
export interface ChangedFile {
	/** Relative to the group's worktree; absolute in a group without one. */
	path: string;
	/** Path before a rename. */
	oldPath?: string;
	status: "added" | "modified" | "deleted" | "renamed";
	added: number;
	removed: number;
	/** Agents that wrote the file, first writer first; empty when a Git scope cannot tell. */
	agents: string[];
	/** Shared by the files one shell run changed in bulk. */
	batch?: string;
	/** Why the change is listed without its content; `unrecorded` may still have some of its lines. */
	contentMissing?: "unrecorded" | "binary" | "too large" | "not a file" | "unreadable";
}

/** The changes in one worktree on one host, or the files outside any repository. */
export interface ChangeGroup {
	/** Stable for a session; a group with the same id replaces the earlier one. */
	id: string;
	/** SSH host; absent for this machine. */
	host?: string;
	/** Repository name. */
	repo?: string;
	/** On this machine, the main checkout (or bare repository) all worktrees of the repository share. */
	repoRoot?: string;
	/** Absolute path of the worktree on its host. */
	worktree?: string;
	branch?: string;
	/** Every agent that wrote a file here and, on a remote host, every agent that ran a command here. */
	agents: string[];
	files: ChangedFile[];
	state: "ready" | "remote-unopened" | "unavailable";
	/** Why the group is unavailable. */
	reason?: string;
	/** `files` holds recorded edits only; commands may have changed more. */
	recordedOnly: boolean;
}

export interface SessionCommit {
	id: string;
	subject: string;
	/** Author date in epoch milliseconds. */
	time: number;
	/** The one agent whose own commit command reported this commit; without one, nothing is known. */
	agent?: string;
}

/** What a group is compared against; `session` is what the session recorded. */
export type ChangeScope = "session" | "uncommitted" | "branch" | { commit: string };

export interface SessionChanges {
	/** Transcripts the last {@link groups} could not read in full; what they hold may be missing. */
	readonly unread: number;
	/** Groups as they are found. Contacts no host. */
	groups(signal: AbortSignal): AsyncIterable<ChangeGroup>;
	/** Look a remote group up on its host; an unreachable one comes back `unavailable`. */
	openRemote(groupId: string, signal: AbortSignal): Promise<ChangeGroup>;
	files(groupId: string, scope: ChangeScope, signal: AbortSignal): Promise<ChangedFile[]>;
	/** Unified diff of one file; empty when nothing differs or the content is not known. */
	diff(groupId: string, scope: ChangeScope, path: string, signal: AbortSignal): Promise<string>;
	/** Newest first: those of the branch and those an agent is known to have made; on a host, the latest. */
	commits(groupId: string, signal: AbortSignal): Promise<SessionCommit[]>;
}

/** The changes recorded for the session tree rooted at `sessionFile`. */
export function openSessionChanges(sessionFile: string): SessionChanges {
	return new RecordedSessionChanges(sessionFile);
}
