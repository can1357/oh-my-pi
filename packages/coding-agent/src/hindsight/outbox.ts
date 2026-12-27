import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger, sanitizeText, tryAcquireFileLock, withFileLock } from "@oh-my-pi/pi-utils";
import type { MemoryWriteScope } from "../memory-backend/global-scope";
import { redactMemorySecrets } from "../memory-backend/redact";
import { writeFileAtomically } from "../utils/atomic-file";
import { resolveTranscriptStrategy } from "./bank";
import { type HindsightClientApi, HindsightError, type RetainResponse } from "./client";

const QUARANTINE_DIR = "quarantine";
/** Undelivered events older than this are quarantined, so a destination no session drains anymore cannot keep them forever. */
const EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Quarantined events stay this long for manual review. */
const QUARANTINE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Undelivered events per destination; past it, writes fail instead of evicting. */
const MAX_EVENTS = 1000;
const BATCH_SIZE = 16;
const EVENT_FILE = /^omp-retain-[a-f0-9]{32}\.json$/;
/** The destination's next publication sequence, written under the queue lock before the events it numbers. */
const SEQUENCE_FILE = "sequence";
/** Statuses that refuse the request body itself; every other failure is retried. */
const REJECTED_PAYLOAD_STATUSES = new Set([400, 413, 422]);

/**
 * Per destination directory, this process's delivery in flight (a drain's, or a direct send's that
 * supersedes a snapshot); it settles without throwing. Shared by every outbox, since subagents'
 * queues drain the destination their parent sends to.
 */
const deliveries = new Map<string, Promise<void>>();

export interface RetainInput {
	content: string;
	context?: string;
	scope?: MemoryWriteScope;
}

/**
 * A published event file. Its mtime is its enqueue time, which its TTL counts from. A tool event is
 * never rewritten; a transcript snapshot is replaced in place by a newer one for the same document,
 * which restarts its TTL.
 */
export interface OutboxEvent {
	version: 1;
	/** Also the server `document_id` unless `documentId` overrides it, so a resend replaces instead of duplicating. */
	id: string;
	/**
	 * The server `document_id` this event replaces; set only on transcript snapshots, which the outbox
	 * may rewrite. A remaining-turn transcript records the id its direct send used, so a replay after an
	 * aborted send overwrites that document instead of adding a second copy of the same turns. Absent
	 * for tool writes and older events, which use `id`.
	 */
	documentId?: string;
	/**
	 * Its place in the destination's publication order, taken from the destination's sequence record
	 * under the queue lock. Delivery within a tag set follows it, never a file time:
	 * events written in one tick of a filesystem's clock share an mtime, and a directory lists them in
	 * an order of its own. An event an older release published has none.
	 */
	sequence?: number;
	scope: MemoryWriteScope;
	tags: string[];
	timestamp: string;
	content: string;
	context: string;
	sessionId: string;
}

/**
 * A remaining-turn transcript persisted before its direct delivery. The event is keyed by
 * `(sessionId, documentId)`, independently of its content: one pending snapshot per document,
 * which a newer snapshot for the same document replaces.
 */
export interface TranscriptRetain {
	sessionId: string;
	/** Server document the direct attempt writes; a replay must replace this same document. */
	documentId: string;
	content: string;
	context: string;
	tags: string[];
	timestamp: Date | string;
}

/** A persisted transcript snapshot, as its direct send must acknowledge it. */
export interface TranscriptReceipt {
	readonly id: string;
	/** The exact file written; a discard removes the file only while it still holds this snapshot. */
	readonly body: string;
}

export interface RetainCall {
	sessionId: string;
	toolCallId: string;
	/** Context for items without their own. */
	context: string;
	/** Tags of project-scoped items; global items are retained untagged. */
	tags: string[] | undefined;
}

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

export interface HindsightOutboxOptions {
	agentDir: string;
	apiUrl: string;
	bankId: string;
	apiToken: string | null;
	client: HindsightClientApi;
	ensureBank: () => Promise<void>;
	/** Records async operation handles from a 2xx retain response before the delivered events are deleted. */
	onAccepted?: (response: RetainResponse) => Promise<void>;
}

interface Pending {
	file: string;
	/** The file's text as read, so a delivered transcript snapshot is deleted only while unreplaced. */
	body: string;
	event: OutboxEvent;
	/** Publication time (mtime): the TTL counts from it, and it orders an older release's unsequenced events. */
	published: number;
}

type SendOutcome = { accepted: RetainResponse } | "rejected" | { error: string };

/**
 * Durable queue of tool-initiated retains and session-end transcript snapshots: one file per
 * memory or snapshot under `<agentDir>/hindsight-outbox/<destination>/`. A 2xx response deletes
 * the event; it means server acceptance, not completed extraction.
 * Each tag set's events go out in the order they were published, which each one's `sequence`
 * records; tag sets go in the order of their first event.
 *
 * Concurrency: a per-destination queue lock serializes capacity checks and
 * publication, and the drainer takes it for the instant it lists and reads
 * events, so a snapshot never lands inside a batch that may still roll back; a
 * per-destination drain lease, released by the OS when its process exits, lets
 * exactly one holder send and delete events. Tool events are never rewritten. A
 * transcript snapshot is replaced atomically (temp file, then rename) under the
 * queue lock by a newer one for the same document, so acknowledging one compares
 * the file with what was delivered under that lock and keeps a newer replacement.
 */
export class HindsightOutbox {
	readonly #root: string;
	readonly #dir: string;
	readonly #options: HindsightOutboxOptions;

	constructor(options: HindsightOutboxOptions) {
		this.#options = options;
		this.#root = path.join(options.agentDir, "hindsight-outbox");
		this.#dir = path.join(this.#root, destinationKey(options.apiUrl, options.bankId));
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
	 * Persists one tool call's items, all or none, before resolving. Returns how many
	 * events are new: a retried call has the same ids and publishes nothing again.
	 */
	async enqueue(call: RetainCall, items: RetainInput[]): Promise<number> {
		if (!call.sessionId || !call.toolCallId) throw new Error("Hindsight retain requires a session and tool call id.");
		const events = items.map((item, index) => this.#event(call, item, index));
		return (await this.#publish(events)).length;
	}

	/**
	 * Persists one remaining-turn transcript before its direct send. Its id derives from
	 * `(sessionId, documentId)`, so a pending snapshot for the same document is replaced:
	 * the newest snapshot supersedes a stale one, and a replay addresses the document the
	 * direct attempt wrote.
	 */
	async enqueueTranscript(retain: TranscriptRetain): Promise<TranscriptReceipt> {
		if (!retain.sessionId || !retain.documentId) {
			throw new Error("Hindsight transcript retain requires a session and document id.");
		}
		const event = this.#transcriptEvent(retain);
		const [body] = await this.#publish([event], true);
		return { id: event.id, body };
	}

	/**
	 * Removes a transcript snapshot its direct send delivered. One a drain already took is
	 * fine; one a newer snapshot has replaced since stays for delivery.
	 */
	async discard(receipt: TranscriptReceipt): Promise<void> {
		const file = path.join(this.#dir, eventFile(receipt.id));
		await withFileLock(path.join(this.#dir, "queue"), () => removeIfUnchanged(file, receipt.body));
	}

	/**
	 * Removes the pending transcript snapshot of `(sessionId, documentId)` whatever it holds. A direct
	 * `full-session` send of the live transcript supersedes any snapshot of that document: a later
	 * replay would overwrite the newer document with older turns.
	 */
	async discardDocument(sessionId: string, documentId: string): Promise<void> {
		const file = path.join(this.#dir, eventFile(transcriptEventId(sessionId, documentId)));
		// Every full-session retain calls this and almost none finds a snapshot: one stat, no lock or directory.
		if (!existsSync(file)) return;
		await withFileLock(path.join(this.#dir, "queue"), () => fs.rm(file, { force: true }));
	}

	/**
	 * Publishes `events` under the queue lock, all or none, and returns the bodies written. A pending
	 * event with the same id is skipped, or with `replace` (one transcript snapshot at a time)
	 * overwritten by the rename, which leaves either the old or the new file whole.
	 */
	async #publish(events: OutboxEvent[], replace = false): Promise<string[]> {
		await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 });
		return withFileLock(path.join(this.#dir, "queue"), async () => {
			const names = await eventFiles(this.#dir);
			const existing = new Set(names);
			const fresh = replace ? events : events.filter(event => !existing.has(eventFile(event.id)));
			const added = replace ? fresh.filter(event => !existing.has(eventFile(event.id))).length : fresh.length;
			if (existing.size + added > MAX_EVENTS) {
				throw new Error(`Hindsight outbox full (${existing.size} undelivered memories); memory NOT queued.`);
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
				throw new Error("Hindsight outbox write failed; memory NOT queued.", { cause: error });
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
			logger.warn("Hindsight quarantine cleanup failed", {
				error: error instanceof Error ? error.message : String(error),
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

	#event(call: RetainCall, item: RetainInput, index: number): OutboxEvent {
		const scope = item.scope ?? "project";
		const context = this.#clean(item.context ?? call.context);
		const content = this.#clean(item.content);
		// Tool call ids are not guaranteed unique, so the persisted fields are part of the
		// identity: a reused id with new content is a new document, not a replacement.
		const identity = JSON.stringify([call.sessionId, call.toolCallId, index, scope, context, content]);
		return {
			version: 1,
			id: `omp-retain-${new Bun.CryptoHasher("sha256").update(identity).digest("hex").slice(0, 32)}`,
			scope,
			tags: scope === "global" ? [] : (call.tags ?? []).map(tag => this.#clean(tag)),
			timestamp: new Date().toISOString(),
			content,
			context,
			sessionId: this.#clean(call.sessionId),
		};
	}

	/**
	 * A remaining-turn transcript is keyed by its session and server document, not its content,
	 * so a later snapshot for the same document replaces a pending stale one. `documentId` is what
	 * the direct send used, so replaying after a partial send replaces that document rather than
	 * adding a second copy of the same turns.
	 */
	#transcriptEvent(retain: TranscriptRetain): OutboxEvent {
		return {
			version: 1,
			id: transcriptEventId(retain.sessionId, retain.documentId),
			// Never sanitized: it must stay byte-identical to the direct send's document_id, or a
			// replay would add a second document instead of replacing that one.
			documentId: retain.documentId,
			scope: "project",
			tags: retain.tags.map(tag => this.#clean(tag)),
			timestamp: typeof retain.timestamp === "string" ? retain.timestamp : retain.timestamp.toISOString(),
			content: this.#clean(retain.content),
			context: this.#clean(retain.context),
			sessionId: this.#clean(retain.sessionId),
		};
	}

	/** Events are stored at rest: strip terminal controls, the bearer token, and recognizable secrets. */
	#clean(text: string): string {
		const token = this.#options.apiToken;
		return redactMemorySecrets(sanitizeText(token ? text.replaceAll(token, "[REDACTED]") : text));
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
		const pending: Pending[] = [];
		try {
			const now = Date.now();
			for (const name of await eventFiles(this.#dir)) {
				const file = path.join(this.#dir, name);
				const entry = await readEvent(file, now);
				if (entry) pending.push(entry);
				else invalid.push(file);
			}
		} finally {
			lease.release();
		}
		// Hindsight unions a request's item tags onto its document(s): one request per tag set, so
		// untagged global memories never share a request with project-tagged ones.
		const groups = new Map<string, Pending[]>();
		for (const entry of pending.sort(byPublication)) {
			const key = JSON.stringify(entry.event.tags.toSorted());
			const group = groups.get(key);
			if (group) group.push(entry);
			else groups.set(key, [entry]);
		}
		result.quarantined += await this.#quarantine(invalid);
		if (groups.size === 0) return;
		await this.#options.ensureBank();
		const { client, bankId } = this.#options;
		const transcriptStrategy = pending.some(({ event }) => event.documentId !== undefined)
			? await resolveTranscriptStrategy(client, bankId)
			: undefined;
		for (const group of groups.values()) {
			for (let start = 0; start < group.length; start += BATCH_SIZE) {
				if (!(await this.#deliverBatch(group.slice(start, start + BATCH_SIZE), result, transcriptStrategy))) {
					result.kept = (await eventFiles(this.#dir)).length;
					return;
				}
			}
		}
	}

	/**
	 * Drops the transcript snapshots in `batch` that changed since this drain read them: a direct send
	 * discarded one it delivered or superseded, or a newer snapshot replaced it. Sending it now would
	 * overwrite that newer document with older turns; a replacement goes out with the next drain.
	 * The lock is released before the request, so a direct send in another process can still land
	 * first and be overwritten; in this process, {@link deliverExclusively} keeps them apart.
	 */
	async #current(batch: Pending[]): Promise<Pending[]> {
		if (batch.every(({ event }) => event.documentId === undefined)) return batch;
		const unchanged = await withFileLock(path.join(this.#dir, "queue"), () =>
			Promise.all(
				batch.map(async ({ file, body, event }) => event.documentId === undefined || (await holds(file, body))),
			),
		);
		return batch.filter((_, index) => unchanged[index]);
	}

	/** Sends the still-current events of `batch`; returns false when a retryable failure should stop this drain. */
	async #deliverBatch(read: Pending[], result: DrainResult, transcriptStrategy: string | undefined): Promise<boolean> {
		const batch = await this.#current(read);
		if (batch.length === 0) return true;
		const outcome = await this.#send(batch, transcriptStrategy);
		if (typeof outcome !== "string" && "accepted" in outcome) {
			await this.#options.onAccepted?.(outcome.accepted);
			await this.#acknowledge(batch);
			result.delivered += batch.length;
			return true;
		}
		if (outcome !== "rejected") {
			result.error = outcome.error;
			return false;
		}
		if (batch.length === 1) {
			result.quarantined += await this.#quarantine([batch[0].file]);
			return true;
		}
		// One refused item fails the whole request; resend singly so only refused items are quarantined.
		for (const pending of batch) {
			if (!(await this.#deliverBatch([pending], result, transcriptStrategy))) return false;
		}
		return true;
	}

	/**
	 * Deletes delivered events. A transcript snapshot (the only events carrying `documentId`) may
	 * have been replaced by a newer one while its send was in flight; that replacement stays.
	 */
	async #acknowledge(batch: Pending[]): Promise<void> {
		const snapshots = batch.filter(({ event }) => event.documentId !== undefined);
		await Promise.all(
			batch.filter(({ event }) => event.documentId === undefined).map(({ file }) => fs.rm(file, { force: true })),
		);
		if (snapshots.length === 0) return;
		await withFileLock(path.join(this.#dir, "queue"), async () => {
			await Promise.all(snapshots.map(({ file, body }) => removeIfUnchanged(file, body)));
		});
	}

	async #send(batch: Pending[], transcriptStrategy: string | undefined): Promise<SendOutcome> {
		try {
			const response = await this.#options.client.retainBatch(
				this.#options.bankId,
				batch.map(({ event }) => ({
					content: event.content,
					context: event.context,
					timestamp: new Date(event.timestamp),
					metadata: { session_id: event.sessionId },
					tags: event.tags.length > 0 ? event.tags : undefined,
					documentId: event.documentId ?? event.id,
					strategy: event.documentId === undefined ? undefined : transcriptStrategy,
					updateMode: "replace",
				})),
				{ async: true },
			);
			return { accepted: response };
		} catch (error) {
			if (error instanceof HindsightError && REJECTED_PAYLOAD_STATUSES.has(error.statusCode ?? 0)) return "rejected";
			return { error: error instanceof Error ? error.message : String(error) };
		}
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
}

function eventFile(id: string): string {
	return `${id}.json`;
}

function transcriptEventId(sessionId: string, documentId: string): string {
	const identity = JSON.stringify([sessionId, "transcript", documentId]);
	return `omp-retain-${new Bun.CryptoHasher("sha256").update(identity).digest("hex").slice(0, 32)}`;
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
				const sequence = (JSON.parse(text) as Partial<OutboxEvent> | null)?.sequence;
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
function byPublication(a: Pending, b: Pending): number {
	const order = (a.event.sequence ?? -1) - (b.event.sequence ?? -1) || a.published - b.published;
	if (order !== 0) return order;
	return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
}

/** Credential-free: query, fragment, and userinfo never reach the directory name. */
function destinationKey(apiUrl: string, bankId: string): string {
	const url = new URL(apiUrl);
	const identity = `${url.origin}${url.pathname.replace(/\/+$/, "")}\0${bankId}`;
	return new Bun.CryptoHasher("sha256").update(identity).digest("hex").slice(0, 16);
}

/** The pending event, or `undefined` when it is malformed or past its TTL. */
async function readEvent(file: string, now: number): Promise<Pending | undefined> {
	const published = (await fs.stat(file)).mtimeMs;
	if (published < now - EVENT_TTL_MS) return undefined;
	try {
		const body = await Bun.file(file).text();
		const event = JSON.parse(body) as OutboxEvent;
		const valid =
			event.version === 1 &&
			eventFile(event.id) === path.basename(file) &&
			(event.scope === "project" || event.scope === "global") &&
			Array.isArray(event.tags) &&
			event.tags.every(tag => typeof tag === "string") &&
			Number.isFinite(Date.parse(event.timestamp)) &&
			typeof event.content === "string" &&
			typeof event.context === "string" &&
			typeof event.sessionId === "string" &&
			(event.documentId === undefined || typeof event.documentId === "string") &&
			(event.sequence === undefined || isSequence(event.sequence));
		return valid ? { file, body, event, published } : undefined;
	} catch {
		return undefined;
	}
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
