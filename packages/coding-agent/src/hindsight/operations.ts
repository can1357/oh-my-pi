import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger, withFileLock } from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "../utils/atomic-file";
import { HindsightError, type HindsightClientApi, type OperationStatusResponse, type RetainResponse } from "./client";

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

interface OperationOutcome {
	status: "completed" | "failed" | "cancelled" | "expired" | "pending";
	failureMessage?: string;
}

interface CheckedOperation {
	entry: TrackedOperation;
	status: OperationStatusResponse | null;
	error?: undefined;
}

interface FailedOperationCheck {
	entry: TrackedOperation;
	error: string;
	permanent: boolean;
	status?: undefined;
}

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
	/** When false, terminal failures stay on disk for a live session to report. */
	reportFailures?: () => boolean;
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
			await writeFileAtomically(this.#file, JSON.stringify({ version: 1, operations } satisfies OperationsRecord));
		});
		return true;
	}

	async hasPending(): Promise<boolean> {
		try {
			return (await this.#read()).length > 0;
		} catch (error) {
			logger.warn("Hindsight: could not read tracked operations", { error: String(error) });
			return false;
		}
	}

	/**
	 * Checks every tracked operation once. Terminal failures are removed and reported only by the
	 * poller that removed them; transient status errors keep the operation for the next poll. While
	 * `reportFailures` is false, failures stay on disk for the next live session to report.
	 */
	async poll(options: OperationPollOptions = {}): Promise<OperationPollResult> {
		const operations = await this.#read();
		if (operations.length === 0) return { failures: [], pending: 0 };

		const checked: Array<CheckedOperation | FailedOperationCheck> = [];
		for (let start = 0; start < operations.length; start += OPERATION_CHECK_CONCURRENCY) {
			const batch = operations.slice(start, start + OPERATION_CHECK_CONCURRENCY);
			const results = await Promise.all(
				batch.map(async entry => {
					try {
						return { entry, status: await this.#client.getOperation(this.#bankId, entry.id) };
					} catch (error) {
						return {
							entry,
							error: error instanceof Error ? error.message : String(error),
							permanent: isPermanentStatusError(error),
						};
					}
				}),
			);
			checked.push(...results);
		}

		const now = Date.now();
		const outcomes = new Map<string, OperationOutcome>();
		for (const result of checked) {
			const entry = result.entry;
			const expired = now - entry.recordedAt > OPERATION_TTL_MS;
			if (result.error !== undefined) {
				logger.debug("Hindsight: could not check tracked operation", {
					operationId: entry.id,
					error: result.error,
				});
				outcomes.set(
					entry.id,
					expired && result.permanent
						? {
								status: "expired",
								failureMessage: `operation status could not be confirmed within 7 days: ${result.error}`,
							}
						: { status: "pending" },
				);
				continue;
			}
			const status = result.status;
			if (status === null || status.status === "not_found" || status.status === "completed") {
				outcomes.set(entry.id, { status: "completed" });
			} else if (status.status === "failed" || status.status === "cancelled") {
				const fallback = status.status === "cancelled" ? "operation was cancelled" : "operation failed";
				outcomes.set(entry.id, {
					status: status.status,
					failureMessage: status.error_message?.trim() || fallback,
				});
			} else {
				outcomes.set(
					entry.id,
					expired
						? { status: "expired", failureMessage: `operation was still ${status.status} after 7 days` }
						: { status: "pending" },
				);
			}
		}

		const failures: FailedRetainOperation[] = [];
		const pending = await withFileLock(this.#lock, async () => {
			const reportFailures = options.reportFailures?.() ?? true;
			const current = await this.#read();
			const removed = new Set<string>();
			const remaining: TrackedOperation[] = [];
			for (const entry of current) {
				const outcome = outcomes.get(entry.id);
				const terminalFailure =
					outcome !== undefined &&
					(outcome.status === "failed" || outcome.status === "cancelled" || outcome.status === "expired");
				if (outcome?.status === "completed" || (terminalFailure && reportFailures)) {
					removed.add(entry.id);
				} else {
					remaining.push(entry);
				}
			}
			if (removed.size > 0) {
				await writeFileAtomically(
					this.#file,
					JSON.stringify({ version: 1, operations: remaining } satisfies OperationsRecord),
				);
			}
			for (const result of checked) {
				const entry = result.entry;
				const outcome = outcomes.get(entry.id);
				const terminalFailure =
					outcome !== undefined &&
					(outcome.status === "failed" || outcome.status === "cancelled" || outcome.status === "expired");
				if (!terminalFailure || !removed.has(entry.id)) continue;
				failures.push({
					operationId: entry.id,
					errorMessage: outcome.failureMessage ?? "operation failed",
					...(outcome.status === "expired" ? { expired: true } : {}),
				});
			}
			failures.sort((a, b) => Number(a.expired ?? false) - Number(b.expired ?? false));
			return remaining.length;
		});
		return { failures, pending };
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
