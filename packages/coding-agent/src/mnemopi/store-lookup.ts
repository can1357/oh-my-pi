import type { Mnemopi } from "@oh-my-pi/pi-mnemopi";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { MnemopiMemoryStore, MnemopiScopedMemoryHit } from "./state";

/** Decodes facts saved either as a SQLite JSON string or as a projected row. */
export function factMetadata(metadata: unknown): Record<string, unknown> {
	if (typeof metadata === "string") {
		try {
			metadata = JSON.parse(metadata);
		} catch {
			return {};
		}
	}
	return isRecord(metadata) ? metadata : {};
}

/** Identifies the store a Mnemopi lookup row came from. */
export function mnemopiMemoryStore(row: Record<string, unknown>): MnemopiMemoryStore {
	return row.memory_store === "episodic" || row.memory_store === "fact" ? row.memory_store : "working";
}

/** Reads the first matching memory in scope and applies the same retirement rule as recall. */
export function findMnemopiMemory(
	targets: readonly { bank: string; memory: Mnemopi }[],
	id: string,
): MnemopiScopedMemoryHit | null {
	for (const { bank, memory } of targets) {
		const raw = memory.get(id);
		if (!isRecord(raw)) continue;
		const store = mnemopiMemoryStore(raw);
		let source: Record<string, unknown> | null = raw;
		if (store === "fact") {
			const sourceId = factMetadata(raw.metadata).source_msg_id;
			const factSource = typeof sourceId === "string" && sourceId.length > 0 ? memory.get(sourceId) : null;
			// Only retirement of a working-memory source hides its facts from recall.
			source = isRecord(factSource) && factSource.memory_store === "working" ? factSource : null;
		}
		return {
			bank,
			store,
			invalidated:
				source !== null &&
				((typeof source.superseded_by === "string" && source.superseded_by.length > 0) ||
					(typeof source.valid_until === "string" && Date.parse(source.valid_until) <= Date.now())),
			row: {
				id: typeof raw.id === "string" ? raw.id : id,
				content: typeof raw.content === "string" ? raw.content : "",
				source: typeof raw.source === "string" ? raw.source : null,
				timestamp: typeof raw.timestamp === "string" ? raw.timestamp : null,
				importance: typeof raw.importance === "number" ? raw.importance : null,
				veracity: typeof raw.veracity === "string" ? raw.veracity : null,
				created_at: typeof raw.created_at === "string" ? raw.created_at : null,
				session_id: typeof raw.session_id === "string" ? raw.session_id : null,
				memory_type: typeof raw.memory_type === "string" ? raw.memory_type : null,
				metadata: raw.metadata ?? raw.metadata_json ?? null,
			},
		};
	}
	return null;
}
