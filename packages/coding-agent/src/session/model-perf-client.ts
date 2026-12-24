/**
 * The main thread's side of the model speed statistics. It draws the UI and reads keys, so samples are
 * written by a worker thread (`./model-perf-worker`): a SQLite write can wait seconds for a busy disk.
 */
import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import type { ServiceTier } from "@oh-my-pi/pi-ai";
import { AsyncDrain, logger } from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { MODEL_PERF_WORKER_ARG } from "../cli/worker-selectors";
import {
	type ModelPerfBatch,
	type ModelPerfInsert,
	type ModelPerfSample,
	type ModelPerfStats,
	ModelPerfStore,
	modelPerfKey,
	modelPerfStats,
	normalizeModelPerfSample,
	readLegacyModelPerf,
} from "./model-perf-store";
import type { ModelPerfReply, ModelPerfRequest } from "./model-perf-worker";

/** One transaction per window replaces one per turn; {@link ModelPerfClient.close} writes what is left. */
const FLUSH_DELAY_MS = 60_000;

export class ModelPerfClient {
	readonly #dbPath: string;
	readonly #agentDbPath: string;
	/** Imported once when set. */
	readonly #statsDbPath: string | undefined;
	/** Names this client's batches in the database, so one written twice counts once. */
	readonly #writer = crypto.randomUUID();
	readonly #drain = new AsyncDrain<ModelPerfInsert>(FLUSH_DELAY_MS, { unref: true });
	/** Samples of the open window, already normalized. */
	#queued: ModelPerfInsert[] = [];
	/** Batches handed to the worker that it has not reported stored, oldest first. */
	#pending: ModelPerfBatch[] = [];
	#seq = 0;
	#sent: PromiseWithResolvers<void> | undefined;
	#worker: Worker | undefined;
	/** Opened on the first read, and for the last write. */
	#store: ModelPerfStore | undefined;
	#importRequested = false;
	#importing = false;
	#closed = false;

	constructor(dbPath: string, agentDbPath: string, statsDbPath?: string) {
		this.#dbPath = dbPath;
		this.#agentDbPath = agentDbPath;
		this.#statsDbPath = statsDbPath;
	}

	/** Resolves once the sample is stored, or storing it failed; a failed batch goes out again with the next one. */
	record(modelKey: string, sample: ModelPerfSample, serviceTier?: ServiceTier | null): Promise<void> {
		const row = normalizeModelPerfSample(modelPerfKey(modelKey, serviceTier), sample);
		if (!row || this.#closed) return Promise.resolve();
		this.#queued.push(row);
		return this.#drain.push(row, () => this.#flush());
	}

	/** Averages including every sample recorded so far. `agentDb` answers until its rows were moved. */
	read(agentDb: Database): Map<string, ModelPerfStats> {
		this.#requestImport();
		const batches = [...this.#pending, { seq: this.#seq + 1, rows: this.#queued }];
		if (!this.#store && fs.existsSync(this.#dbPath)) this.#store = this.#openStore();
		const stored = this.#store?.read(this.#writer);
		if (!stored) return modelPerfStats(readLegacyModelPerf(agentDb), batches);
		return modelPerfStats(
			stored.rows,
			batches.filter(batch => batch.seq > stored.seq),
		);
	}

	/** Writes what is left before returning, also from `process.on("exit")`, where no worker can answer. */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#batchQueued();
		try {
			if (this.#pending.length > 0) {
				this.#store ??= this.#openStore();
				this.#store.apply(this.#writer, this.#pending);
			}
		} catch (error) {
			logger.warn("Failed to record model perf", { error: String(error) });
		}
		this.#store?.close();
		this.#store = undefined;
		this.#send({ type: "close" });
		this.#settle();
	}

	#openStore(): ModelPerfStore {
		return new ModelPerfStore(this.#dbPath, this.#agentDbPath);
	}

	#batchQueued(): void {
		if (this.#queued.length === 0) return;
		this.#pending.push({ seq: ++this.#seq, rows: this.#queued });
		this.#queued = [];
	}

	#flush(): Promise<void> | undefined {
		if (this.#closed) return undefined;
		this.#batchQueued();
		this.#requestImport();
		if (!this.#startWorker()) return undefined;
		this.#sent ??= Promise.withResolvers<void>();
		this.#send({ type: "apply", writer: this.#writer, batches: this.#pending });
		return this.#sent.promise;
	}

	#requestImport(): void {
		if (this.#importRequested || !this.#statsDbPath) return;
		if (!this.#startWorker()) return;
		this.#importRequested = true;
		this.#importing = true;
		this.#send({ type: "backfill", statsDbPath: this.#statsDbPath });
	}

	#send(request: ModelPerfRequest): void {
		this.#worker?.postMessage(request);
	}

	#settle(): void {
		this.#sent?.resolve();
		this.#sent = undefined;
	}

	/** An idle worker costs tens of MB, and the next flush is a minute away: let it go. */
	#stopIdleWorker(): void {
		if (this.#pending.length > 0 || this.#importing || this.#closed) return;
		this.#send({ type: "close" });
		this.#worker = undefined;
	}

	/** False when the OS refused the thread: batches stay pending, and the next flush tries again. */
	#startWorker(): boolean {
		if (this.#worker) return true;
		let worker: Worker;
		try {
			worker = spawnModelPerfWorker();
		} catch (error) {
			logger.warn("Could not start the model perf worker", { error: String(error) });
			return false;
		}
		this.#worker = worker;
		const stopped = (error: string): void => {
			worker.terminate();
			if (this.#worker !== worker) return;
			this.#worker = undefined;
			this.#importing = false;
			if (!this.#closed) logger.warn("Model perf worker stopped", { error });
			this.#settle();
		};
		worker.addEventListener("message", (event: MessageEvent<ModelPerfReply>) => {
			const reply = event.data;
			switch (reply.type) {
				case "applied":
					this.#pending = this.#pending.filter(batch => batch.seq > reply.seq);
					if (this.#pending.length === 0) this.#settle();
					this.#stopIdleWorker();
					return;
				case "failed":
					// The next flush starts a fresh worker and sends every batch still pending.
					stopped(reply.error);
					return;
				case "backfilled":
					if (reply.imported > 0) logger.info("Imported model perf history from stats.db", reply);
					this.#importing = false;
					this.#stopIdleWorker();
					return;
				case "closed":
					stopped("closed");
					return;
			}
		});
		worker.addEventListener("error", (event: ErrorEvent) => stopped(event.message));
		worker.addEventListener("close", () => stopped("the worker exited"));
		worker.unref();
		this.#send({ type: "open", dbPath: this.#dbPath, agentDbPath: this.#agentDbPath });
		return true;
	}
}

function spawnModelPerfWorker(): Worker {
	const host = workerHostEntry();
	return host
		? new Worker(host, { type: "module", argv: [MODEL_PERF_WORKER_ARG] })
		: new Worker(new URL("./model-perf-worker.ts", import.meta.url).href, { type: "module" });
}

/** Bundle probe: the worker stores one sample in a private directory, never the user's. */
export async function smokeTestModelPerfWorker(): Promise<void> {
	await using temp = await TempDir.create("omp-model-perf-");
	const worker = spawnModelPerfWorker();
	const stored = Promise.withResolvers<void>();
	const timer = setTimeout(() => stored.reject(new Error("model perf worker did not answer")), 30_000);
	worker.addEventListener("message", (event: MessageEvent<ModelPerfReply>) => {
		if (event.data.type === "failed") stored.reject(new Error(event.data.error));
		if (event.data.type === "closed") stored.resolve();
	});
	worker.addEventListener("error", (event: ErrorEvent) => stored.reject(new Error(event.message)));
	const send = (request: ModelPerfRequest): void => worker.postMessage(request);
	try {
		send({ type: "open", dbPath: temp.join("model-perf.db"), agentDbPath: temp.join("agent.db") });
		const row = normalizeModelPerfSample("smoke/model", { outputTokens: 1, durationMs: 1 });
		send({ type: "apply", writer: "smoke", batches: [{ seq: 1, rows: row ? [row] : [] }] });
		send({ type: "close" });
		await stored.promise;
	} finally {
		clearTimeout(timer);
		worker.terminate();
	}
}
