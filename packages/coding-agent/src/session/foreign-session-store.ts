import type { Usage } from "@oh-my-pi/pi-ai";
import type { SessionManager } from "./session-manager";

/** Zero usage for imported assistant messages: foreign transcripts do not record token accounting OMP can trust. */
export function emptyForeignUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** External coding-agent session source supported by OMP imports. */
export type ForeignSessionSource = "claude" | "codex" | "agy";

/** Lightweight source metadata used to choose a foreign session before loading its transcript. */
export interface ForeignSessionInfo {
	readonly source: ForeignSessionSource;
	readonly id: string;
	readonly path: string;
	readonly cwd: string;
	readonly title?: string;
	readonly created: Date;
	readonly modified: Date;
	readonly messageCount?: number;
	readonly firstMessage?: string;
	/** Source conversation this one was forked from, when the source records it. */
	readonly forkedFrom?: string;
}

/** Lists and converts sessions owned by another coding agent. */
export interface ForeignSessionStore {
	readonly source: ForeignSessionSource;
	/** Lists source sessions without parsing complete transcripts. */
	list(): Promise<ForeignSessionInfo[]>;
	/** Converts one source session into a non-persistent OMP session. */
	load(session: ForeignSessionInfo): Promise<SessionManager>;
}
