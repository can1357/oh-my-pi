export type JsonScalar = string | number | boolean | null;
export type JsonValue = JsonScalar | JsonValue[] | { [key: string]: JsonValue };
export type Metadata = Record<string, JsonValue>;
export type Veracity = "stated" | "inferred" | "tool" | "imported" | "unknown" | (string & {});

export interface MemoryInput {
	content: string;
	source?: string | null;
	timestamp?: string | Date | null;
	session_id?: string;
	importance?: number;
	metadata?: Metadata | null;
	veracity?: Veracity;
	scope?: string | null;
	valid_until?: string | Date | null;
}

export interface MemoryStats {
	working_count: number;
	episodic_count: number;
	embedding_count?: number;
	annotation_count?: number;
	triple_count?: number;
}
