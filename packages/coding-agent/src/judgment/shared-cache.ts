/**
 * The process's judgment answer cache. The main thread draws the UI and reads keys, so it reaches the
 * database only through a worker thread (`./cache-store-worker`): a SQLite call there can wait seconds
 * for a busy disk or for another omp process.
 */
import * as path from "node:path";
import { type Answer, idMap, type JudgmentRequest, type Questions } from "@oh-my-pi/pi-ai";
import { getJudgmentCacheDbPath, isBunTestRuntime, isInteractiveHost, logger, postmortem } from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { JUDGMENT_CACHE_STORE_WORKER_ARG } from "../cli/worker-selectors";
import { pingJudgmentDaemon } from "../daemon/modules/judgment";
import { isMainThread } from "../thread/identity";
import { type BilledAnswers, type CachedAnswers, JudgmentCache, sameQuestion, stateKey } from "./cache";
import type { JudgmentCacheReply, JudgmentCacheRequest } from "./cache-store-worker";

/** How long a judgment waits for its cached answers before it asks the provider instead. */
const LOOKUP_TIMEOUT_MS = 1_000;
/** How long a lookup waits behind queued writes before a second worker reads the database for it. */
const READER_DELAY_MS = 100;
/** How long exit and `/restart` wait for queued writes. */
const WRITES_TIMEOUT_MS = 3_000;
/** Writes waiting for the worker, by count and by UTF-16 units of state text; further ones are dropped. */
const MAX_QUEUED_RECORDS = 256;
const MAX_QUEUED_STATE = 32 * 1024 * 1024;

/** Where judgments look up and record answers. Best-effort: neither call reports a database failure. */
export interface JudgmentAnswerCache {
	/** Answers already recorded for `request`'s questions under `model`. */
	lookup(model: string, request: JudgmentRequest): CachedAnswers | Promise<CachedAnswers>;
	/** Record one billed request and its answers. */
	record(model: string, cached: CachedAnswers, questions: Questions, result: BilledAnswers): void;
}

/** A write the worker has not finished. */
interface QueuedRecord {
	readonly model: string;
	readonly stateId: string;
	/** Length of its state text. */
	readonly size: number;
	readonly questions: Questions;
	readonly answers: Record<string, Answer>;
}

/**
 * A {@link JudgmentCache} on its own worker thread. Once its worker fails, every lookup misses. A write can
 * sit on that thread for seconds, for a lock or a slow disk, and neither holds up a reader of the database:
 * lookups made meanwhile are also answered by a second worker, which lives until the writes are done.
 */
export class JudgmentCacheClient implements JudgmentAnswerCache {
	#worker: Worker | undefined;
	/** Answers lookups while writes hold up `#worker`. */
	#reader: Worker | undefined;
	#nextLookup = 0;
	readonly #lookups = new Map<number, (answers: [string, Answer][]) => void>();
	/** Oldest first. */
	readonly #records: QueuedRecord[] = [];
	#queuedState = 0;
	#dropping = false;
	/** Wake the {@link flush} calls waiting for the queued writes. */
	readonly #flushes = new Set<() => void>();
	/** A {@link flush} gave up on the queued writes: until one more is done, nothing waits for them again. */
	#writesTimedOut = false;
	#closed: PromiseWithResolvers<void> | undefined;
	readonly #dbPath: string;

	/** `onOpened` runs once the worker holds the database open. */
	constructor(dbPath: string, onOpened?: () => void) {
		this.#dbPath = dbPath;
		const worker = spawnWorker();
		this.#worker = worker;
		worker.addEventListener("message", (event: MessageEvent<JudgmentCacheReply>) => {
			const reply = event.data;
			switch (reply.type) {
				case "opened":
					onOpened?.();
					return;
				case "failed":
					this.#fail(reply.error);
					return;
				case "found":
					this.#lookups.get(reply.id)?.(reply.answers);
					return;
				case "recorded":
					this.#queuedState -= this.#records.shift()?.size ?? 0;
					this.#dropping = false;
					this.#writesTimedOut = false;
					this.#holdProcess();
					if (this.#records.length === 0) {
						this.#stopReader();
						this.#wakeFlushes();
					}
					return;
				case "closed":
					this.#stop();
					return;
			}
		});
		worker.addEventListener("error", (event: ErrorEvent) => this.#fail(event.message));
		worker.addEventListener("close", () => this.#fail("the worker exited"));
		this.#send({ type: "open", path: dbPath, interactiveHost: isInteractiveHost() });
		worker.unref();
	}

	/**
	 * A database that has not answered within {@link LOOKUP_TIMEOUT_MS} counts as holding no answers.
	 * @throws {AIError.ValidationError} when an image is not valid embedded image content.
	 */
	async lookup(model: string, request: JudgmentRequest): Promise<CachedAnswers> {
		const key = stateKey(request);
		if (!this.#worker || this.#closed) return { ...key, answers: idMap() };
		// Taken now: a write can finish after the reader looked and before its reply arrives.
		const answers = this.#queuedAnswers(key.stateId, model, request.questions);
		const questions = Object.entries(request.questions).filter(([name]) => !answers[name]);
		if (questions.length === 0) return { ...key, answers };
		const id = this.#nextLookup++;
		const { promise, resolve } = Promise.withResolvers<[string, Answer][]>();
		this.#lookups.set(id, resolve);
		const timer = setTimeout(() => {
			logger.debug("judgment cache slow; treating lookup as a miss");
			resolve([]);
		}, LOOKUP_TIMEOUT_MS);
		const message: JudgmentCacheRequest = {
			type: "lookup",
			id,
			stateId: key.stateId,
			model,
			questions,
		};
		this.#send(message);
		const readerTimer = setTimeout(() => {
			if (this.#records.length > 0) this.#startReader()?.postMessage(message);
		}, READER_DELAY_MS);
		for (const [name, answer] of await promise) answers[name] = answer;
		clearTimeout(timer);
		clearTimeout(readerTimer);
		this.#lookups.delete(id);
		return { ...key, answers };
	}

	record(model: string, cached: CachedAnswers, questions: Questions, result: BilledAnswers): void {
		if (!this.#worker || this.#closed) return;
		const size = cached.state.length;
		if (
			this.#records.length >= MAX_QUEUED_RECORDS ||
			(this.#records.length > 0 && this.#queuedState + size > MAX_QUEUED_STATE)
		) {
			if (!this.#dropping) logger.debug("judgment cache cannot keep up; dropping answers");
			this.#dropping = true;
			return;
		}
		const { provider, model: servedModel, usage, answers } = result;
		this.#records.push({ model, stateId: cached.stateId, size, questions, answers });
		this.#queuedState += size;
		this.#holdProcess();
		this.#send({
			type: "record",
			model,
			stateId: cached.stateId,
			state: cached.state,
			questions: Object.entries(questions),
			result: { provider, model: servedModel, usage, answers: Object.entries(answers) },
		});
	}

	/** Wait for the queued writes, for at most {@link WRITES_TIMEOUT_MS}; the cache stays usable. */
	async flush(): Promise<void> {
		if (!this.#worker || this.#records.length === 0 || this.#writesTimedOut) return;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#flushes.add(resolve);
		const timer = setTimeout(() => {
			logger.warn("judgment cache writes still waiting; continuing without them", { queued: this.#records.length });
			this.#writesTimedOut = true;
			resolve();
		}, WRITES_TIMEOUT_MS);
		await promise;
		clearTimeout(timer);
		this.#flushes.delete(resolve);
	}

	/**
	 * Finish the queued writes, for at most {@link WRITES_TIMEOUT_MS}, and stop the worker. Writes that
	 * already outlasted a {@link flush} are given up at once.
	 */
	async close(): Promise<void> {
		if (!this.#worker) return;
		if (this.#writesTimedOut) {
			this.#stop();
			return;
		}
		if (!this.#closed) {
			this.#closed = Promise.withResolvers<void>();
			this.#worker.ref();
			this.#send({ type: "close" });
		}
		const timer = setTimeout(() => this.#stop(), WRITES_TIMEOUT_MS);
		await this.#closed.promise;
		clearTimeout(timer);
	}

	/** What the queued writes will store for `questions`. */
	#queuedAnswers(stateId: string, model: string, questions: Questions): Record<string, Answer> {
		const found = idMap<Answer>();
		for (const record of this.#records) {
			if (record.stateId !== stateId || record.model !== model) continue;
			for (const name in questions) {
				const asked = record.questions[name];
				const answer = record.answers[name];
				if (asked && answer && sameQuestion(name, asked, questions[name])) found[name] = answer;
			}
		}
		return found;
	}

	/** Undefined when the OS refused the thread; the lookup then waits for the writes. */
	#startReader(): Worker | undefined {
		if (this.#reader) return this.#reader;
		let reader: Worker;
		try {
			reader = spawnWorker();
		} catch (error) {
			logger.debug("Could not start the judgment cache reader", { error: String(error) });
			return undefined;
		}
		this.#reader = reader;
		const stopped = (): void => {
			if (this.#reader === reader) this.#reader = undefined;
			reader.terminate();
		};
		reader.addEventListener("message", (event: MessageEvent<JudgmentCacheReply>) => {
			const reply = event.data;
			if (reply.type === "failed" || reply.type === "closed") stopped();
			else if (reply.type === "found" && this.#reader === reader) this.#lookups.get(reply.id)?.(reply.answers);
		});
		reader.addEventListener("error", stopped);
		reader.addEventListener("close", stopped);
		const open: JudgmentCacheRequest = { type: "open", path: this.#dbPath, interactiveHost: isInteractiveHost() };
		reader.postMessage(open);
		reader.unref();
		return reader;
	}

	/** Every lookup the reader was given also went to the worker, which answers it now. */
	#stopReader(): void {
		const close: JudgmentCacheRequest = { type: "close" };
		this.#reader?.postMessage(close);
		this.#reader = undefined;
	}

	#send(request: JudgmentCacheRequest): void {
		this.#worker?.postMessage(request);
	}

	/** A command that ends right after a judgment still writes its answers; an idle worker holds nothing open. */
	#holdProcess(): void {
		if (this.#records.length > 0) this.#worker?.ref();
		else if (!this.#closed) this.#worker?.unref();
	}

	#wakeFlushes(): void {
		for (const resolve of this.#flushes) resolve();
	}

	#fail(error: string): void {
		if (!this.#worker) return;
		logger.warn("judgment cache unavailable; judgments run uncached", { error });
		this.#stop();
	}

	#stop(): void {
		const worker = this.#worker;
		this.#worker = undefined;
		worker?.terminate();
		this.#reader?.terminate();
		this.#reader = undefined;
		for (const resolve of this.#lookups.values()) resolve([]);
		this.#wakeFlushes();
		this.#closed?.resolve();
	}
}

let shared: JudgmentAnswerCache | null | undefined;

/**
 * Process-wide cache at {@link getJudgmentCacheDbPath}, opened on first use
 * and closed at exit. When the database cannot be opened, the failure is
 * logged once and judgments proceed uncached: the main thread's client then
 * misses every lookup, and a subagent thread gets `undefined`. Also `undefined`
 * under the test runner, where mocked answers must never persist into or be
 * served from the user's cache; tests inject {@link JudgmentCache.open} explicitly.
 */
export function sharedJudgmentCache(): JudgmentAnswerCache | undefined {
	if (isBunTestRuntime()) return undefined;
	if (shared === undefined) {
		try {
			// Resolved once: `/move` changes the process directory, and the client's second worker opens the path later.
			const dbPath = path.resolve(getJudgmentCacheDbPath());
			const maintain = (): void => {
				pingJudgmentDaemon(dbPath).catch(error =>
					logger.debug("judgment cache: maintenance ping failed", { error: String(error) }),
				);
			};
			let cache: JudgmentCache | JudgmentCacheClient;
			if (isMainThread()) {
				const client = new JudgmentCacheClient(dbPath, maintain);
				// `postmortem.cleanup()` skips the exit-only close below, and its caller may exit right after it.
				postmortem.register("judgment-cache-writes", () => client.flush());
				cache = client;
			} else {
				// A subagent thread draws no UI: its own connection needs no second thread.
				cache = JudgmentCache.open(dbPath);
				maintain();
			}
			postmortem.register("judgment-cache", () => cache.close(), { exitOnly: true });
			shared = cache;
		} catch (error) {
			logger.warn("judgment cache unavailable; judgments run uncached", { error: String(error) });
			shared = null;
		}
	}
	return shared ?? undefined;
}

/**
 * Wait for the shared cache's queued writes. Call it before `process.exit()` or an exec: neither waits for
 * the exit cleanup {@link sharedJudgmentCache} registers, and both end the worker with its queue.
 */
export async function flushSharedJudgmentCache(): Promise<void> {
	if (shared instanceof JudgmentCacheClient) await shared.flush();
}

function spawnWorker(): Worker {
	const host = workerHostEntry();
	return host
		? new Worker(host, { type: "module", argv: [JUDGMENT_CACHE_STORE_WORKER_ARG] })
		: new Worker(new URL("./cache-store-worker.ts", import.meta.url).href, { type: "module" });
}

/** Bundle probe: the worker opens and closes a database in a private directory, never the user's. */
export async function smokeTestJudgmentCacheStoreWorker(): Promise<void> {
	await using temp = await TempDir.create("omp-judgment-store-");
	const opened = Promise.withResolvers<void>();
	const timer = setTimeout(() => opened.reject(new Error("judgment cache store worker did not open")), 30_000);
	const cache = new JudgmentCacheClient(temp.join("cache.db"), opened.resolve);
	try {
		await opened.promise;
	} finally {
		clearTimeout(timer);
		await cache.close();
	}
}
