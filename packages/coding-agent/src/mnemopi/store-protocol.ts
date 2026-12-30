/**
 * Wire contract between the main thread and the Mnemopi store worker
 * (`./store-worker`), which owns every bank's SQLite connections so recall,
 * retention and consolidation never run on the TUI's event loop (#22061).
 *
 * The first message main posts is {@link MnemopiStoreInit}, transferring the
 * reply port a worker blocks on when it calls one of main's synchronous
 * callbacks (the offline and provider policy checks Mnemopi consults while it
 * embeds). Everything after it is an RPC frame of `../thread/rpc`.
 */
import type {
	MemoryFacadeStats,
	MnemopiOptions,
	RecallEnhancedOptions,
	RecallFacadeOptions,
	RecallResult,
	RememberFacadeOptions,
	RememberInput,
} from "@oh-my-pi/pi-mnemopi";
import type { RpcMethod } from "../thread/rpc";

/** Exported-class kind of a bank the worker opened. */
export const MNEMOPI_BANK_KIND = "mnemopi-bank";

/** First message to the worker: the sync-reply channel of its RPC link. */
export interface MnemopiStoreInit {
	readonly type: "mnemopi-store-init";
	readonly replyPort: MessagePort;
	readonly counter: SharedArrayBuffer;
}

/** A row `get` returns from the working, episodic or facts table; fields are as stored. */
export interface MnemopiStoredMemoryRow {
	id?: unknown;
	content?: unknown;
	source?: unknown;
	timestamp?: unknown;
	importance?: unknown;
	veracity?: unknown;
	created_at?: unknown;
	memory_store?: unknown;
	memory_type?: unknown;
	session_id?: unknown;
	metadata?: unknown;
	metadata_json?: unknown;
	valid_until?: unknown;
	superseded_by?: unknown;
}

/** One retained transcript row of a session, read to restore how many user turns were retained. */
export interface MnemopiRetentionCursorRow {
	content: string;
	sourceId: string | null;
	retainedThroughUserTurn: number | null;
}

/** Recall options a bank accepts; `queryEmbedding` crosses as a plain array. */
export type MnemopiRecallOptions = RecallFacadeOptions & RecallEnhancedOptions;

/** Calls the store worker serves. */
export type MnemopiStoreApi = {
	/** Liveness probe for `omp --smoke-test`. */
	ping: RpcMethod<[], "pong">;
	/** Opens a bank; the result arrives on main as a {@link MnemopiBankProtocol} proxy. */
	open: RpcMethod<[options: MnemopiOptions], object>;
};

/** Main serves nothing by name; the worker reaches main only through callbacks passed in bank options. */
export type MnemopiStoreHostApi = Record<string, never>;

/** Operations on one open bank, each a method of Mnemopi (or its Beam store) on the worker. */
export type MnemopiBankProtocol = {
	remember: RpcMethod<[memory: string | RememberInput, options: RememberFacadeOptions], string>;
	get: RpcMethod<[id: string], MnemopiStoredMemoryRow | null>;
	update: RpcMethod<[id: string, content: string | null, importance: number | null], boolean>;
	forget: RpcMethod<[id: string], boolean>;
	invalidate: RpcMethod<[id: string, replacementId: string | null], boolean>;
	recallEnhanced: RpcMethod<[query: string, limit: number, options: MnemopiRecallOptions], RecallResult[]>;
	embedQuery: RpcMethod<[query: string], number[] | null>;
	formatContext: RpcMethod<[results: readonly RecallResult[], format: "bullet" | "json"], string>;
	getStats: RpcMethod<[], MemoryFacadeStats>;
	retentionCursorRows: RpcMethod<[sessionId: string], MnemopiRetentionCursorRow[]>;
	setBusyTimeout: RpcMethod<[timeoutMs: number], void>;
	/** The connection's busy timeout in milliseconds, as SQLite reports it; only tests read it. */
	busyTimeout: RpcMethod<[], number>;
	/** Consolidates this session's eligible working memory, or every session's with `allSessions`. */
	sleep: RpcMethod<[allSessions: boolean], void>;
	flushExtractions: RpcMethod<[], void>;
	close: RpcMethod<[], void>;
};
