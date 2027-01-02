import { isRecord, readLines } from "@oh-my-pi/pi-utils";

/** A non-empty string field of a foreign record. */
export function stringField(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A finite number field of a foreign record, 0 when absent. */
export function numberField(record: Record<string, unknown>, key: string): number {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Epoch milliseconds from a numeric or date-string foreign timestamp. */
export function timestampMs(value: unknown, fallback: number): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return fallback;
}

/** One readable object record from a foreign JSONL transcript. */
export interface ForeignJsonRecord {
	readonly value: Record<string, unknown>;
	readonly line: number;
}

/** Stream valid object records while tolerating malformed or truncated lines; a `.zst` file is read through zstd. */
export async function* readForeignJsonRecords(filePath: string): AsyncGenerator<ForeignJsonRecord> {
	const decoder = new TextDecoder();
	const file = Bun.file(filePath).stream();
	const stream = filePath.endsWith(".zst") ? file.pipeThrough(new DecompressionStream("zstd")) : file;
	let line = 0;
	for await (const bytes of readLines(stream)) {
		line += 1;
		try {
			const value: unknown = JSON.parse(decoder.decode(bytes));
			if (isRecord(value)) yield { value, line };
		} catch {
			// A partially-written line must not hide the readable transcript prefix.
		}
	}
}

/** Read every valid object record from a foreign JSONL transcript. */
export async function collectForeignJsonRecords(filePath: string): Promise<ForeignJsonRecord[]> {
	const records: ForeignJsonRecord[] = [];
	for await (const record of readForeignJsonRecords(filePath)) records.push(record);
	return records;
}
