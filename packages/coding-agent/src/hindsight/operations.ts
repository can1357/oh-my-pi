import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger, withFileLock } from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "../utils/atomic-file";
import { type HindsightClientApi, HindsightError, type OperationStatusResponse, type RetainResponse } from "./client";

const OPERATIONS_FILE = "operations.json";
const OPERATIONS_LOCK = "operations";
const MAX_TRACKED_OPERATIONS = 500;
const OPERATION_CHECK_CONCURRENCY = 8;
const OPERATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface TrackedOperation {
	id: string;
	recordedAt: number;
}

interface OperationsRecord {
	version: 1;
	operations: TrackedOperation[];
}

/**
 * What one status request said. A `settled` operation leaves the store, with the failure to report
 * if it had one; `unreachable` is a transient error, which says nothing about the operation.
 */
type OperationCheck = "pending" | "unreachable" | { settled: FailedRetainOperation | null };

export interface FailedRetainOperation {
	operationId: string;
	errorMessage: string;
	expired?: true;
}

export interface OperationPollResult {
	failures: FailedRetainOperation[];
	pending: number;
}

export interface HindsightOperationTrackerOptions {
	dir: string;
	bankId: string;
	client: Pick<HindsightClientApi, "getOperation">;
}

export interface OperationPollOptions {
	/** Aborts the status requests; every operation then stays on disk for the next live session to report. */
	signal?: AbortSignal;
}

function isPermanentStatusError(error: unknown): boolean {
	if (!(error instanceof HindsightError)) return false;
	const status = error.statusCode;
	return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function retainOperationIds(response: RetainResponse): string[] {
	const ids: string[] = [];
	const add = (id: unknown) => {
		if (typeof id === "string" && id.length > 0 && !ids.includes(id)) ids.push(id);
	};
	add(response.operation_id);
	if (Array.isArray(response.operation_ids)) {
		for (const id of response.operation_ids) add(id);
	}
	return ids;
}

/**
 * Durable handles for accepted asynchronous retains. The outbox deletes an event once Hindsight
 * accepts it, long before extraction finishes; these ids let the current or a later session poll
 * the operation and surface a failure the old delivery path could not see. Past seven days, stuck
 * or permanently rejected operations expire. Transient errors keep the handle, because an
 * unreachable server says nothing about the operation.
 */
export class HindsightOperationTracker {
	readonly #dir: string;
	readonly #bankId: string;
	readonly #client: Pick<HindsightClientApi, "getOperation">;
	readonly #file: string;
	readonly #lock: string;

	constructor(options: HindsightOperationTrackerOptions) {
		this.#dir = options.dir;
		this.#bankId = options.bankId;
		this.#client = options.client;
		this.#file = path.join(options.dir, OPERATIONS_FILE);
		this.#lock = path.join(options.dir, OPERATIONS_LOCK);
	}

	/** Persists operation ids from a retain response; returns false when it carried none. */
	async record(response: RetainResponse): Promise<boolean> {
		const ids = retainOperationIds(response);
		if (ids.length === 0) return false;
		await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 });
		await withFileLock(this.#lock, async () => {
			const current = await this.#read();
			const known = new Set(current.map(entry => entry.id));
			const recordedAt = Date.now();
			let added = false;
			for (const id of ids) {
				if (known.has(id)) continue;
				known.add(id);
				current.push({ id, recordedAt });
				added = true;
			}
			if (!added) return;
			let operations = current;
			if (current.length > MAX_TRACKED_OPERATIONS) {
				const dropped = current.length - MAX_TRACKED_OPERATIONS;
				operations = current.slice(dropped);
				logger.warn("Hindsight: dropped oldest tracked retain operations", {
					bankId: this.#bankId,
					count: dropped,
					capacity: MAX_TRACKED_OPERATIONS,
				});
			}
			await this.#write(operations);
		});
		return true;
	}

	/**
	 * Checks every tracked operation once. Terminal failures are removed and reported only by the
	 * poller that removed them; transient status errors keep the operation for the next poll. A batch
	 * without a single answer ends the poll, so an unreachable server costs one round of timeouts.
	 */
	async poll({ signal }: OperationPollOptions = {}): Promise<OperationPollResult> {
		const operations = await this.#read();
		if (operations.length === 0) return { failures: [], pending: 0 };

		const settled = new Map<string, FailedRetainOperation | null>();
		for (let start = 0; start < operations.length; start += OPERATION_CHECK_CONCURRENCY) {
			const batch = operations.slice(start, start + OPERATION_CHECK_CONCURRENCY);
			const checks = await Promise.all(batch.map(entry => this.#check(entry, signal)));
			if (signal?.aborted) return { failures: [], pending: operations.length };
			checks.forEach((check, index) => {
				if (typeof check === "object") settled.set(batch[index].id, check.settled);
			});
			if (checks.every(check => check === "unreachable")) break;
		}
		if (settled.size === 0) return { failures: [], pending: operations.length };

		return withFileLock(this.#lock, async () => {
			const current = await this.#read();
			if (signal?.aborted) return { failures: [], pending: current.length };
			const failures: FailedRetainOperation[] = [];
			const remaining: TrackedOperation[] = [];
			for (const entry of current) {
				const failure = settled.get(entry.id);
				if (failure === undefined) remaining.push(entry);
				else if (failure) failures.push(failure);
			}
			if (remaining.length < current.length) await this.#write(remaining);
			return { failures, pending: remaining.length };
		});
	}

	async #check(entry: TrackedOperation, signal: AbortSignal | undefined): Promise<OperationCheck> {
		const expired = Date.now() - entry.recordedAt > OPERATION_TTL_MS;
		const expire = (errorMessage: string): OperationCheck =>
			expired ? { settled: { operationId: entry.id, errorMessage, expired: true } } : "pending";
		let operation: OperationStatusResponse | null;
		try {
			operation = await this.#client.getOperation(this.#bankId, entry.id, { signal });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger.debug("Hindsight: could not check tracked operation", { operationId: entry.id, error: message });
			if (!isPermanentStatusError(error)) return "unreachable";
			return expire(`operation status could not be confirmed within 7 days: ${message}`);
		}
		if (operation === null) return { settled: null };
		switch (operation.status) {
			case "not_found":
			case "completed":
				return { settled: null };
			case "failed":
			case "cancelled": {
				const fallback = operation.status === "cancelled" ? "operation was cancelled" : "operation failed";
				return { settled: { operationId: entry.id, errorMessage: operation.error_message?.trim() || fallback } };
			}
			default:
				return expire(`operation was still ${operation.status} after 7 days`);
		}
	}

	#write(operations: TrackedOperation[]): Promise<void> {
		return writeFileAtomically(this.#file, JSON.stringify({ version: 1, operations } satisfies OperationsRecord));
	}

	async #read(): Promise<TrackedOperation[]> {
		let text: string;
		try {
			text = await fs.readFile(this.#file, "utf8");
		} catch (error) {
			if (isEnoent(error)) return [];
			throw error;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return [];
		}
		if (!parsed || typeof parsed !== "object") return [];
		const record = parsed as Partial<OperationsRecord>;
		if (record.version !== 1 || !Array.isArray(record.operations)) return [];
		const operations: TrackedOperation[] = [];
		for (const entry of record.operations) {
			if (!entry || typeof entry !== "object") continue;
			const id = (entry as Partial<TrackedOperation>).id;
			if (typeof id !== "string" || id.length === 0) continue;
			const recordedAt = (entry as Partial<TrackedOperation>).recordedAt;
			operations.push({
				id,
				recordedAt: typeof recordedAt === "number" && Number.isFinite(recordedAt) ? recordedAt : 0,
			});
		}
		return operations;
	}
}
