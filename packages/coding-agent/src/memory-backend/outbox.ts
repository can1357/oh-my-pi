/**
 * Durable outbox for tool-initiated memory writes (`retain`, `learn`), shared by the
 * remote memory backends, plus Hindsight's session-end transcript snapshots. One file
 * per memory or snapshot under `<root>/<destinationKey>/`; a backend supplies the event
 * shape and the send step.
 */
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { shortenPath } from "../utils/render-utils";
import {
	errorMessage,
	isEnoent,
	isRecord,
	logger,
	sanitizeText,
	tryAcquireFileLock,
	withFileLock,
} from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "../utils/atomic-file";
import { memoryNoticeErrorText } from "./messages";
import { redactMemorySecrets } from "./redact";

const QUARANTINE_DIR = "quarantine";
/** Undelivered events older than this are quarantined, so a destination no session drains anymore cannot keep them forever. */
const EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Quarantined events stay this long for manual review. */
const QUARANTINE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Undelivered events per destination; past it, writes fail instead of evicting. */
const MAX_EVENTS = 1000;
const EVENT_FILE = /^omp-retain-[a-f0-9]{32}\.json$/;
/** The destination's next publication sequence, written under the queue lock before the events it numbers. */
const SEQUENCE_FILE = "sequence";
/** Statuses that refuse the request body itself; every other failure is retried. */
const REJECTED_PAYLOAD_STATUSES = new Set([400, 413, 422]);
const FLUSH_INTERVAL_MS = 5_000;
const RETRY_MAX_MS = 30 * 60 * 1000;

/**
 * Per destination directory, this process's delivery in flight (a drain's, or a direct send's that
 * supersedes a snapshot); it settles without throwing. Shared by every outbox, since subagents'
 * queues drain the destination their parent sends to.
 */
const deliveries = new Map<string, Promise<void>>();

/**
 * Fields every published event carries. Its file mtime is its enqueue time, which its TTL counts from.
 * A tool event is never rewritten; a snapshot (an event carrying `documentId`) is replaced in place by
 * a newer one for the same document, which restarts its TTL.
 */
export interface MemoryOutboxEvent {
	version: 1;
	/** Also the server-side document id unless `documentId` overrides it, so a resend replaces instead of duplicating. */
	id: string;
	/**
	 * The server document id this event replaces; set only on snapshots, which the outbox may rewrite.
	 * Absent for tool writes and older events, which use `id`.
	 */
	documentId?: string;
	/**
	 * Its place in the destination's publication order, taken from the destination's sequence record
	 * under the queue lock. Delivery within a group follows it, never a file time:
	 * events written in one tick of a filesystem's clock share an mtime, and a directory lists them in
	 * an order of its own. An event an older release published has none.
	 */
	sequence?: number;
}

/** A persisted snapshot, as its direct send must acknowledge it. */
export interface SnapshotReceipt {
	readonly id: string;
	/** The exact file written; a discard removes the file only while it still holds this snapshot. */
	readonly body: string;
}

export type OutboxSendOutcome = "accepted" | "rejected" | { error: string };

export interface DrainResult {
	/** Another holder is draining this destination, or an enqueue is mid-batch; nothing was sent. */
	busy: boolean;
	delivered: number;
	/** Events refused by the server, malformed, or past their TTL, across all destinations. */
	quarantined: number;
	/** Set when a retryable failure stopped delivery; `kept` events remain for retry. */
	error?: string;
	kept: number;
}

export interface MemoryOutboxOptions<E extends MemoryOutboxEvent> {
	/** Backend outbox root, e.g. `<agentDir>/hindsight-outbox`. */
	root: string;
	/** Server URL and container (bank or namespace scope) events are for; credentials never reach the key. */
	apiUrl: string;
	container: string;
	/** Backend name in error messages. */
	label: string;
	/** Backend fields of a parsed event; `version` and `id` are checked already. */
	isEvent: (event: Record<string, unknown>) => event is E & Record<string, unknown>;
	/** Delivers one batch; map failures with {@link sendFailure}. */
	send: (batch: E[]) => Promise<OutboxSendOutcome>;
	/** Runs once per drain before the first send, e.g. creating the destination. */
	prepare?: () => Promise<void>;
	/** Events per request; default 1. */
	batchSize?: number;
	/** Events with different keys never share a request. */
	groupKey?: (event: E) => string;
}

interface Pending<E> {
	file: string;
	/** The file's text as read, so a delivered snapshot is deleted only while unreplaced. */
	body: string;
	event: E;
	/** Publication time (mtime): the TTL counts from it, and it orders an older release's unsequenced events. */
	published: number;
}

/** Event id derived from everything persisted, so a retried call publishes nothing new. */
export function outboxEventId(identity: unknown[]): string {
	return `omp-retain-${new Bun.CryptoHasher("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32)}`;
}

/** Events are stored at rest: strip terminal controls, then the backend credential and recognizable secrets. */
export function cleanOutboxText(text: string, secret: string | null | undefined): string {
	// Redact after stripping controls: a styled copy of the credential only becomes contiguous once they are gone.
	const clean = sanitizeText(text);
	return redactMemorySecrets(secret ? clean.replaceAll(secret, "[REDACTED]") : clean);
}

/** A refused request body quarantines; anything else is retried. */
export function sendFailure(error: unknown, status: number | undefined): OutboxSendOutcome {
	if (REJECTED_PAYLOAD_STATUSES.has(status ?? 0)) return "rejected";
	return { error: errorMessage(error) };
}

/**
 * A 2xx response deletes the event; it means server acceptance, not completed extraction.
 * Each group's events go out in the order they were published, which each one's `sequence`
 * records; groups go in the order of their first event.
 *
 * Concurrency: a per-destination queue lock serializes capacity checks and
 * publication, and the drainer takes it for the instant it lists and reads
 * events, so a snapshot never lands inside a batch that may still roll back; a
 * per-destination drain lease, released by the OS when its process exits, lets
 * exactly one holder send and delete events. Tool events are never rewritten. A
 * snapshot is replaced atomically (temp file, then rename) under the queue lock by
 * a newer one for the same document, so acknowledging one compares the file with
 * what was delivered under that lock and keeps a newer replacement.
 */
export class MemoryOutbox<E extends MemoryOutboxEvent> {
	readonly #root: string;
	readonly #dir: string;
	readonly #options: MemoryOutboxOptions<E>;

	constructor(options: MemoryOutboxOptions<E>) {
		this.#options = options;
		this.#root = options.root;
		this.#dir = path.join(this.#root, destinationKey(options.apiUrl, options.container));
	}

	/** Where refused, malformed, and expired events go for review. */
	get quarantineDir(): string {
		return path.join(this.#root, QUARANTINE_DIR);
	}

	/** Directory holding this destination's outbox state. */
	get destinationDir(): string {
		return this.#dir;
	}

	/**
	 * Persists one tool call's events, all or none, before resolving. Returns how many
	 * are new: a retried call has the same ids and publishes nothing again.
	 */
	async enqueue(events: E[]): Promise<number> {
		return (await this.#publish(events)).length;
	}

	/**
	 * Persists one snapshot (an event carrying `documentId`), replacing a pending one with the same id:
	 * the newest snapshot supersedes a stale one.
	 */
	async enqueueSnapshot(event: E & { documentId: string }): Promise<SnapshotReceipt> {
		if (typeof event.documentId !== "string" || !event.documentId) throw new Error("Snapshot requires a document ID");
		const [body] = await this.#publish([event], true);
		return { id: event.id, body };
	}

	/** Removes a snapshot its direct send delivered. One a drain already took is fine; one a newer snapshot has replaced since stays for delivery. */
	async discard(receipt: SnapshotReceipt): Promise<void> {
		const file = path.join(this.#dir, eventFile(receipt.id));
		await withFileLock(path.join(this.#dir, "queue"), () => removeIfUnchanged(file, receipt.body));
	}

	/**
	 * Removes the pending event `id` whatever it holds: a direct send of the live document supersedes
	 * any snapshot of it, which a later replay would overwrite with older content.
	 */
	async discardEvent(id: string): Promise<void> {
		const file = path.join(this.#dir, eventFile(id));
		// Almost every call finds nothing: one stat, no lock or directory.
		if (!existsSync(file)) return;
		await withFileLock(path.join(this.#dir, "queue"), () => fs.rm(file, { force: true }));
	}

	/**
	 * Publishes `events` under the queue lock, all or none, and returns the bodies written. A pending
	 * event with the same id is skipped, or with `replace` (one snapshot at a time) overwritten by the
	 * rename, which leaves either the old or the new file whole.
	 */
	async #publish(events: E[], replace = false): Promise<string[]> {
		const { label } = this.#options;
		const ids = new Set<string>();
		for (const { id } of events) {
			eventFile(id);
			if (ids.has(id)) throw new Error(`${label}: duplicate outbox event ID`);
			ids.add(id);
		}
		await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 });
		return withFileLock(path.join(this.#dir, "queue"), async () => {
			const names = await eventFiles(this.#dir);
			const existing = new Set(names);
			const fresh = replace ? events : events.filter(event => !existing.has(eventFile(event.id)));
			const added = replace ? fresh.filter(event => !existing.has(eventFile(event.id))).length : fresh.length;
			if (existing.size + added > MAX_EVENTS) {
				throw new Error(`${label} outbox full (${existing.size} undelivered memories); memory NOT queued.`);
			}
			const written: string[] = [];
			const bodies: string[] = [];
			try {
				// The queue lock serializes publication, so this call's events follow every pending one, in item order.
				let sequence =
					fresh.length > 0
						? await this.#reserveSequences(
								names,
								fresh.map(event => eventFile(event.id)),
							)
						: 0;
				for (const event of fresh) {
					const name = eventFile(event.id);
					const file = path.join(this.#dir, name);
					const body = JSON.stringify({ ...event, sequence: sequence++ });
					await writeFileAtomically(file, body);
					// A replaced snapshot is not rolled back: the newer one superseded it.
					if (!existing.has(name)) written.push(file);
					bodies.push(body);
				}
				await syncDirectory(this.#dir);
			} catch (error) {
				await Promise.all(written.map(file => fs.rm(file, { force: true })));
				throw new Error(`${label} outbox write failed; memory NOT queued.`, { cause: error });
			}
			return bodies;
		});
	}

	/**
	 * Reserves sequences for the events named `added`, under the queue lock, by advancing the destination's
	 * record before any of them is written: a write that fails afterwards leaves a gap, never a reused number.
	 * The record also lists the events it numbered. A release before it numbers by scanning the pending
	 * events and may share the outbox, so the pending events the record does not list are read; a missing
	 * or damaged record, or one with no room left, is rebuilt from every pending event.
	 */
	async #reserveSequences(names: string[], added: string[]): Promise<number> {
		const file = path.join(this.#dir, SEQUENCE_FILE);
		const count = added.length;
		const fits = (next: number) => isSequence(next) && next <= Number.MAX_SAFE_INTEGER - (count - 1);
		const record = await readSequenceRecord(file);
		let next: number;
		// Only a damaged event holds a sequence this high; once a drain sends it, the rebuilt sequence starts over.
		// The bound is checked without adding to `next`, which past 2^53 would round back into range.
		if (record === undefined || !fits(record.next)) next = await scanSequence(this.#dir, names);
		else {
			const unlisted = names.filter(name => !record.events.has(name));
			next = Math.max(record.next, await scanSequence(this.#dir, unlisted));
		}
		if (!fits(next)) throw new Error("no safe integer sequence is left for this call's events");
		const events = [...new Set([...names, ...added])];
		await writeFileAtomically(file, JSON.stringify({ next: next + count, events } satisfies SequenceRecord));
		return next;
	}

	/**
	 * Sends this destination's events and quarantines every destination's expired
	 * ones, then prunes quarantine. Stops at the first retryable failure; events stay
	 * on disk for the next drain. Pruning is best-effort and never fails delivery.
	 */
	async drain(): Promise<DrainResult> {
		const result: DrainResult = { busy: false, delivered: 0, quarantined: 0, kept: 0 };
		let destinations: string[];
		try {
			destinations = (await fs.readdir(this.#root, { withFileTypes: true }))
				.filter(entry => entry.isDirectory() && entry.name !== QUARANTINE_DIR)
				.map(entry => path.join(this.#root, entry.name));
		} catch (error) {
			if (isEnoent(error)) return result;
			throw error;
		}
		for (const dir of destinations) {
			const own = dir === this.#dir;
			const lease = own && deliveries.has(dir) ? null : tryAcquireFileLock(path.join(dir, "drain"));
			if (!lease) {
				if (own) result.busy = true;
				continue;
			}
			try {
				if (own) await this.deliverExclusively(() => this.#deliver(result));
				else await this.#expire(dir, result);
			} finally {
				lease.release();
			}
		}
		try {
			await this.#pruneQuarantine();
		} catch (error) {
			logger.warn(`${this.#options.label} quarantine cleanup failed`, {
				error: errorMessage(error),
			});
		}
		return result;
	}

	/**
	 * Runs `deliver` once this process's delivery to the destination settles; drains starting meanwhile
	 * defer as if contended. A direct send of a document a pending snapshot may also hold goes through
	 * here: a drain in flight could otherwise overwrite it with that older snapshot. Another process's
	 * drain stays best-effort (see {@link #current}).
	 */
	async deliverExclusively<T>(deliver: () => Promise<T>): Promise<T> {
		for (let prior = deliveries.get(this.#dir); prior; prior = deliveries.get(this.#dir)) await prior;
		const run = deliver();
		const settled = run.then(
			() => {},
			() => {},
		);
		deliveries.set(this.#dir, settled);
		try {
			return await run;
		} finally {
			if (deliveries.get(this.#dir) === settled) deliveries.delete(this.#dir);
		}
	}

	async #deliver(result: DrainResult): Promise<void> {
		// The snapshot must land between batches, never inside one: an enqueue that
		// fails midway rolls its files back, and what a drain already sent cannot be
		// unsent. The queue lock enqueue holds across publication and rollback keeps
		// this snapshot out of that window; when it is taken, defer like drain-lease
		// contention, since delivery always retries.
		const lease = tryAcquireFileLock(path.join(this.#dir, "queue"));
		if (!lease) {
			result.busy = true;
			return;
		}
		const invalid: string[] = [];
		const pending: Pending<E>[] = [];
		try {
			const now = Date.now();
			for (const name of await eventFiles(this.#dir)) {
				const file = path.join(this.#dir, name);
				const entry = await this.#readEvent(file, now);
				if (entry) pending.push(entry);
				else invalid.push(file);
			}
		} finally {
			lease.release();
		}
		const { groupKey, batchSize = 1 } = this.#options;
		const groups = new Map<string, Pending<E>[]>();
		for (const entry of pending.sort(byPublication)) {
			const key = groupKey?.(entry.event) ?? "";
			const group = groups.get(key);
			if (group) group.push(entry);
			else groups.set(key, [entry]);
		}
		result.quarantined += await this.#quarantine(invalid);
		if (groups.size === 0) return;
		await this.#options.prepare?.();
		for (const group of groups.values()) {
			for (let start = 0; start < group.length; start += batchSize) {
				if (!(await this.#deliverBatch(group.slice(start, start + batchSize), result))) {
					result.kept = (await eventFiles(this.#dir)).length;
					return;
				}
			}
		}
	}

	/**
	 * Drops the snapshots in `batch` that changed since this drain read them: a direct send discarded
	 * one it delivered or superseded, or a newer snapshot replaced it. Sending it now would overwrite
	 * that newer document with older content; a replacement goes out with the next drain. The lock is
	 * released before the request, so a direct send in another process can still land first and be
	 * overwritten; in this process, {@link deliverExclusively} keeps them apart.
	 */
	async #current(batch: Pending<E>[]): Promise<Pending<E>[]> {
		if (batch.every(({ event }) => event.documentId === undefined)) return batch;
		const unchanged = await withFileLock(path.join(this.#dir, "queue"), () =>
			Promise.all(
				batch.map(async ({ file, body, event }) => event.documentId === undefined || (await holds(file, body))),
			),
		);
		return batch.filter((_, index) => unchanged[index]);
	}

	/** Sends the still-current events of `batch`; returns false when a retryable failure should stop this drain. */
	async #deliverBatch(read: Pending<E>[], result: DrainResult): Promise<boolean> {
		const batch = await this.#current(read);
		if (batch.length === 0) return true;
		const outcome = await this.#options.send(batch.map(({ event }) => event));
		if (outcome === "accepted") {
			await this.#acknowledge(batch);
			result.delivered += batch.length;
			return true;
		}
		if (outcome !== "rejected") {
			result.error = outcome.error;
			return false;
		}
		if (batch.length === 1) {
			const { file, body, event } = batch[0];
			// A refusal applies only to the version sent, not a newer snapshot under the same id.
			result.quarantined +=
				event.documentId === undefined
					? await this.#quarantine([file])
					: await withFileLock(path.join(this.#dir, "queue"), async () =>
							(await holds(file, body)) ? this.#quarantine([file]) : 0,
						);
			return true;
		}
		// One refused item fails the whole request; resend singly so only refused items are quarantined.
		for (const pending of batch) {
			if (!(await this.#deliverBatch([pending], result))) return false;
		}
		return true;
	}

	/** Deletes delivered events. A snapshot may have been replaced by a newer one while its send was in flight; that replacement stays. */
	async #acknowledge(batch: Pending<E>[]): Promise<void> {
		const snapshots = batch.filter(({ event }) => event.documentId !== undefined);
		await Promise.all(
			batch.filter(({ event }) => event.documentId === undefined).map(({ file }) => fs.rm(file, { force: true })),
		);
		if (snapshots.length === 0) return;
		await withFileLock(path.join(this.#dir, "queue"), async () => {
			await Promise.all(snapshots.map(({ file, body }) => removeIfUnchanged(file, body)));
		});
	}

	/** Quarantines another destination's expired events; their owner may never drain again. */
	async #expire(dir: string, result: DrainResult): Promise<void> {
		const cutoff = Date.now() - EVENT_TTL_MS;
		const expired: string[] = [];
		for (const name of await eventFiles(dir)) {
			const file = path.join(dir, name);
			if ((await fs.stat(file)).mtimeMs < cutoff) expired.push(file);
		}
		result.quarantined += await this.#quarantine(expired);
	}

	/** Moves `files` to quarantine and starts their review period. */
	async #quarantine(files: string[]): Promise<number> {
		if (files.length === 0) return 0;
		const dir = this.quarantineDir;
		await fs.mkdir(dir, { recursive: true, mode: 0o700 });
		return withFileLock(dir, async () => {
			const now = new Date();
			for (const file of files) {
				const target = path.join(dir, path.basename(file));
				await fs.rename(file, target);
				// The review period starts now, not at enqueue.
				await fs.utimes(target, now, now);
			}
			return files.length;
		});
	}

	/** Deletes quarantined events past their review period. */
	async #pruneQuarantine(): Promise<void> {
		const dir = this.quarantineDir;
		await withFileLock(dir, async () => {
			let names: string[];
			try {
				names = await fs.readdir(dir);
			} catch (error) {
				if (isEnoent(error)) return;
				throw error;
			}
			const cutoff = Date.now() - QUARANTINE_TTL_MS;
			for (const name of names) {
				const file = path.join(dir, name);
				try {
					if ((await fs.stat(file)).mtimeMs < cutoff) await fs.rm(file, { force: true });
				} catch (error) {
					if (!isEnoent(error)) throw error;
				}
			}
		});
	}

	/** The pending event, or `undefined` when it is malformed or past its TTL. */
	async #readEvent(file: string, now: number): Promise<Pending<E> | undefined> {
		const published = (await fs.stat(file)).mtimeMs;
		if (published < now - EVENT_TTL_MS) return undefined;
		try {
			const body = await Bun.file(file).text();
			const event: unknown = JSON.parse(body);
			const valid =
				isRecord(event) &&
				event.version === 1 &&
				typeof event.id === "string" &&
				eventFile(event.id) === path.basename(file) &&
				(event.documentId === undefined || typeof event.documentId === "string") &&
				(event.sequence === undefined || isSequence(event.sequence)) &&
				this.#options.isEvent(event);
			return valid ? { file, body, event, published } : undefined;
		} catch {
			return undefined;
		}
	}
}

export interface MemoryOutboxQueueOptions<E extends MemoryOutboxEvent, I> {
	/** Backend name in notices. */
	label: string;
	/** Destination (bank or namespace scope) named in log warnings; never a credential. */
	destination: string;
	/** Called on first use: queues that never write touch no disk. */
	createOutbox: () => MemoryOutbox<E>;
	/** One tool call's events; throws to refuse the whole call. */
	toEvents: (toolCallId: string, items: I[]) => E[];
	notice: (message: string) => void;
	/** Published events that trigger an immediate drain instead of the debounce. */
	flushBatchSize: number;
}

/**
 * Delivery of one session's outbox writes. Events are durable before `enqueue`
 * resolves; flushes deliver every pending event for the destination, including
 * ones earlier processes left behind, and retry failures on a backoff timer.
 */
export class MemoryOutboxQueue<E extends MemoryOutboxEvent, I> {
	readonly #options: MemoryOutboxQueueOptions<E, I>;
	#outbox?: MemoryOutbox<E>;
	#timer?: NodeJS.Timeout;
	/** The in-flight drain; resolves `true` when it ended without a retryable failure or contention. */
	#flushing?: Promise<boolean>;
	#closed = false;
	/** Events this queue published since its last drain started. */
	#pending = 0;
	/** Consecutive drains stopped by a retryable failure; drives the retry backoff. */
	#failures = 0;

	constructor(options: MemoryOutboxQueueOptions<E, I>) {
		this.#options = options;
	}

	/** Created on first use: queues that never write touch no disk. */
	get #box(): MemoryOutbox<E> {
		this.#outbox ??= this.#options.createOutbox();
		return this.#outbox;
	}

	get destinationDir(): string {
		return this.#box.destinationDir;
	}

	/** A delivery is running (started by an enqueue, a flush or the retry timer). */
	get flushing(): boolean {
		return this.#flushing !== undefined;
	}

	/** Resolves once every item of the call is durable; rejects, queueing nothing, when it cannot be. */
	async enqueue(toolCallId: string, items: I[]): Promise<void> {
		if (this.#closed) throw new Error(`${this.#options.label} retain queue is closed.`);
		// Await first: `#pending += await …` reads the counter before publishing, so an overlapping
		// enqueue's count would be overwritten and a drain in flight would not drain again for it.
		const published = await this.#box.enqueue(this.#options.toEvents(toolCallId, items));
		this.#pending += published;
		if (this.#pending >= this.#options.flushBatchSize) {
			void this.flush();
			return;
		}
		this.#schedule(FLUSH_INTERVAL_MS);
	}

	/**
	 * Persists a snapshot before its direct send, replacing a pending one of the same document.
	 * Deliberately not gated on {@link dispose}: a session-end send runs on a disposed state. Not
	 * counted as pending: the direct send owns delivery, and a snapshot it leaves behind (aborted at
	 * the shutdown deadline) waits for the next start's drain, so a flush already in flight must not
	 * re-drain it alongside that send.
	 */
	persistSnapshot(event: E & { documentId: string }): Promise<SnapshotReceipt> {
		return this.#box.enqueueSnapshot(event);
	}

	/** Drops the durable copy of a snapshot its direct send delivered, unless a newer snapshot replaced it. */
	discardSnapshot(receipt: SnapshotReceipt): Promise<void> {
		return this.#box.discard(receipt);
	}

	/** Drops a pending event whatever it holds, e.g. a snapshot a direct send just replaced with the live document. */
	discardEvent(id: string): Promise<void> {
		return this.#box.discardEvent(id);
	}

	/** Runs a direct send that supersedes a pending snapshot apart from this process's drains of the destination. */
	deliverExclusively<T>(deliver: () => Promise<T>): Promise<T> {
		return this.#box.deliverExclusively(deliver);
	}

	#schedule(delay: number): void {
		if (!this.#closed && !this.#timer) {
			this.#timer = setTimeout(() => {
				this.#timer = undefined;
				void this.flush();
			}, delay);
			// Don't pin the event loop alive just for a pending retain flush.
			this.#timer.unref?.();
		}
	}

	/** Delivers pending events; a closed queue starts none (they stay on disk for the next process). */
	async flush(): Promise<void> {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
		if (this.#flushing) {
			// Coalesce: wait for the in-flight drain and any re-drain its owner starts, then
			// drain anything that landed after them so we don't strand items.
			let drained = true;
			while (this.#flushing) drained = await this.#flushing;
			if (drained && this.#pending > 0) await this.flush();
			return;
		}
		if (this.#closed) return;

		this.#pending = 0;
		this.#flushing = this.#drain();
		let drained: boolean;
		try {
			drained = await this.#flushing;
		} finally {
			this.#flushing = undefined;
		}
		// An event published after this drain took its outbox snapshot missed it. Drain it now
		// instead of waiting for another caller to flush, unless the drain failed or met
		// contention: the retry it scheduled picks the event up without bypassing its backoff.
		if (drained && this.#pending > 0) await this.flush();
	}

	/** Returns whether the drain ended without a retryable failure or contention; otherwise it scheduled a retry. */
	async #drain(): Promise<boolean> {
		const { label, notice, destination } = this.#options;
		let outbox: MemoryOutbox<E>;
		let result: DrainResult;
		try {
			outbox = this.#box;
			result = await outbox.drain();
		} catch (err) {
			const errorText = errorMessage(err);
			logger.warn(`${label} outbox drain failed`, { destination, error: errorText });
			notice(`${label} outbox unavailable: ${memoryNoticeErrorText(errorText)}. Undelivered memories stay on disk.`);
			this.#schedule(FLUSH_INTERVAL_MS);
			return false;
		}
		if (result.quarantined > 0) {
			notice(
				`${result.quarantined} ${label} ${result.quarantined === 1 ? "memory" : "memories"} moved to ${shortenPath(outbox.quarantineDir)} (refused by the server, malformed, or undelivered for 7 days); review within 30 days.`,
			);
		}
		if (result.error === undefined) {
			this.#failures = 0;
			// Another holder owns this destination (draining it, sending a snapshot directly, or
			// enqueueing a batch that may still roll back); events it did not list wait for us.
			if (result.busy) {
				this.#schedule(FLUSH_INTERVAL_MS);
				return false;
			}
			return true;
		}
		logger.warn(`${label} retain delivery failed`, { destination, kept: result.kept, error: result.error });
		// One notice per outage, not per retry.
		if (++this.#failures === 1) {
			notice(
				`Memory retention failed; ${result.kept} ${result.kept === 1 ? "memory" : "memories"} kept in the ${label} outbox for retry: ${memoryNoticeErrorText(result.error)}`,
			);
		}
		// Exponential backoff from the debounce interval; ±20% jitter spreads processes sharing an outage.
		const backoff = Math.min(RETRY_MAX_MS, FLUSH_INTERVAL_MS * 2 ** (this.#failures - 1));
		this.#schedule(Math.round(backoff * (0.8 + Math.random() * 0.4)));
		return false;
	}

	dispose(): void {
		this.#closed = true;
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}
}

function eventFile(id: string): string {
	const name = `${id}.json`;
	if (typeof id !== "string" || !EVENT_FILE.test(name)) throw new Error("Invalid outbox event ID");
	return name;
}

async function eventFiles(dir: string): Promise<string[]> {
	return (await fs.readdir(dir)).filter(name => EVENT_FILE.test(name));
}

/** Whether `file` still holds `body`; a file already gone does not. */
async function holds(file: string, body: string): Promise<boolean> {
	try {
		return (await fs.readFile(file, "utf8")) === body;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/** Deletes `file` while it still holds `body`; a file a newer write replaced, or one already gone, stays as is. */
async function removeIfUnchanged(file: string, body: string): Promise<void> {
	if (await holds(file, body)) await fs.rm(file, { force: true });
}

/** The destination's next sequence and the pending events numbered from the record. */
interface SequenceRecord {
	next: number;
	events: string[];
}

/** The sequence record, or undefined when it is missing or damaged. */
async function readSequenceRecord(file: string): Promise<{ next: number; events: Set<string> } | undefined> {
	let text: string;
	try {
		text = await fs.readFile(file, "utf8");
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	let record: Partial<SequenceRecord> | null;
	try {
		record = JSON.parse(text);
	} catch {
		return undefined;
	}
	const events = record?.events;
	if (!isSequence(record?.next) || !Array.isArray(events) || !events.every(name => typeof name === "string")) {
		return undefined;
	}
	return { next: record.next, events: new Set(events) };
}

/**
 * One past the highest sequence among the pending events `names` lists. A file that vanished was delivered
 * or quarantined by a drain. One that is not JSON, or has no sequence (an older release's), adds nothing:
 * a drain quarantines the first and sends the second before every sequenced event. Any other read failure
 * is thrown, since skipping a pending event could place this call before it.
 */
async function scanSequence(dir: string, names: string[]): Promise<number> {
	const sequences = await Promise.all(
		names.map(async name => {
			let text: string;
			try {
				text = await fs.readFile(path.join(dir, name), "utf8");
			} catch (error) {
				if (isEnoent(error)) return -1;
				throw error;
			}
			try {
				const sequence = (JSON.parse(text) as Partial<MemoryOutboxEvent> | null)?.sequence;
				return isSequence(sequence) ? sequence : -1;
			} catch {
				return -1;
			}
		}),
	);
	let next = 0;
	for (const sequence of sequences) if (sequence >= next) next = sequence + 1;
	return next;
}

function isSequence(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

/**
 * Publication order, total whatever the directory listing or file times. An older release's events carry
 * no sequence and go first, by mtime: they were published before any sequenced one unless that release
 * still runs beside this one. The file name breaks the ties left.
 */
function byPublication<E extends MemoryOutboxEvent>(a: Pending<E>, b: Pending<E>): number {
	const order = (a.event.sequence ?? -1) - (b.event.sequence ?? -1) || a.published - b.published;
	if (order !== 0) return order;
	return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
}

/** Credential-free: query, fragment, and userinfo never reach the directory name. */
function destinationKey(apiUrl: string, container: string): string {
	const url = new URL(apiUrl);
	const identity = `${url.origin}${url.pathname.replace(/\/+$/, "")}\0${container}`;
	return new Bun.CryptoHasher("sha256").update(identity).digest("hex").slice(0, 16);
}

async function syncDirectory(dir: string): Promise<void> {
	// Windows cannot open a directory for fsync; file contents are still synced before rename.
	if (process.platform === "win32") return;
	const handle = await fs.open(dir, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}
