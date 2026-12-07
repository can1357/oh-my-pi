import type { MessagePort } from "node:worker_threads";
import type { Mnemopi, MnemopiOptions, RecallResult, RememberFacadeOptions, RememberInput } from "@oh-my-pi/pi-mnemopi";
import type { MnemopiEmbeddingRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import type { RpcMethod } from "../thread/rpc";
import type { MnemopiScopedMemoryHit } from "./state";

export interface MnemopiStoreInit {
	type: "mnemopi-store-init";
	replyPort: MessagePort;
	counter: SharedArrayBuffer;
}

interface MnemopiRetentionCursorRow {
	content: string | null;
	sourceId: string | null;
	retainedThroughUserTurn: number | null;
}

/** Recover the latest durable transcript cursor. Read content only for legacy rows. */
export function readMnemopiRetentionCursor(memory: Mnemopi, sessionId: string): number {
	using statement = memory.beam.db.prepare<MnemopiRetentionCursorRow, [string]>(`
		SELECT CASE WHEN json_extract(metadata_json, '$.retained_through_user_turn') IS NULL THEN content END AS content,
		       json_extract(metadata_json, '$.source_id') AS sourceId,
		       CAST(json_extract(metadata_json, '$.retained_through_user_turn') AS INTEGER) AS retainedThroughUserTurn
		FROM working_memory
		WHERE source = 'coding-agent-transcript'
		  AND json_extract(metadata_json, '$.session_id') = ?
	`);
	let cursor = 0;
	const legacyPrefix = `${sessionId}-`;
	for (const { content, sourceId, retainedThroughUserTurn } of statement.iterate(sessionId)) {
		if (retainedThroughUserTurn !== null && Number.isInteger(retainedThroughUserTurn)) {
			cursor = Math.max(cursor, retainedThroughUserTurn);
		} else if (content !== null && (sourceId === sessionId || sourceId?.startsWith(legacyPrefix))) {
			// Old rows used the same id suffix for incremental and cumulative transcripts.
			// Take the largest row, not their sum: over-counting can skip unseen turns.
			let turns = 0;
			for (const line of content.split(/\r?\n/)) {
				if (line === "[role: user]") turns++;
			}
			cursor = Math.max(cursor, turns);
		}
	}
	return cursor;
}

/** An embedding abandoned at the deadline can still warm the query cache. */
export async function recallMnemopiBank(
	memory: Mnemopi,
	bank: string,
	query: string,
	topK: number,
	embedDeadline?: AbortSignal,
): Promise<RecallResult[]> {
	let queryEmbedding: number[] | null | undefined;
	if (embedDeadline) {
		queryEmbedding = null;
		if (!embedDeadline.aborted) {
			try {
				const vector = await untilAborted(embedDeadline, memory.embedQuery(query));
				if (vector) queryEmbedding = Array.from(vector);
			} catch (error) {
				if (!embedDeadline.aborted) throw error;
				logger.warn("Mnemopi: automatic recall stopped waiting for the query embedding; recalling by keyword");
			}
		}
	}
	return memory.recallEnhanced(query, topK, { includeFacts: true, channelId: bank, queryEmbedding });
}

interface StoreEmbeddingOptions extends Omit<MnemopiEmbeddingRuntimeOptions, "provider"> {
	provider?: {
		embed(texts: readonly string[]): Promise<number[][]>;
		available?(): boolean | Promise<boolean>;
	};
}

export interface MnemopiStoreBankOptions extends Omit<MnemopiOptions, "db" | "embeddings"> {
	readonly embeddings?: false | StoreEmbeddingOptions;
}

export interface MnemopiStoreMaintenance {
	flush?: boolean;
	sleep?: "session" | "all";
}

export type MnemopiStoreApi = {
	open: RpcMethod<[banks: readonly MnemopiStoreBankOptions[]], void>;
	recall: RpcMethod<[bank: string, query: string, topK: number, embedDeadline?: AbortSignal], RecallResult[]>;
	remember: RpcMethod<[bank: string, content: string | RememberInput, options: RememberFacadeOptions], string>;
	retentionCursor: RpcMethod<[bank: string, sessionId: string], number>;
	hasMemories: RpcMethod<[banks: readonly string[], ids: readonly string[]], string[]>;
	getMemories: RpcMethod<[banks: readonly string[], ids: readonly string[]], Array<MnemopiScopedMemoryHit | null>>;
	maintain: RpcMethod<[options: MnemopiStoreMaintenance], void>;
	closeBanks: RpcMethod<[], void>;
};

export type MnemopiStoreHostApi = {
	openLocalModel: RpcMethod<
		[model: string, cacheDir?: string],
		(texts: string[], batchSize?: number) => Promise<number[][]>
	>;
};
