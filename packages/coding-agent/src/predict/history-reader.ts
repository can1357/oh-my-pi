import { Database } from "bun:sqlite";
import { withTimeout } from "@oh-my-pi/pi-utils/async";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { PREDICT_HISTORY_WORKER_ARG } from "../cli/worker-selectors";
import type { HistoryPage, HistoryReply, HistoryRequest } from "./history-worker";

/** SQLite's WAL read-lock retries can outlast a session lease request, even with a short busy timeout. */
export class PredictionHistory {
	#worker: Worker | undefined | null;
	#nextId = 0;
	readonly #pending = new Map<number, PromiseWithResolvers<HistoryPage>>();

	constructor(readonly path: string) {}

	async read(after: number, limit: number): Promise<HistoryPage> {
		if (this.#worker === null) throw new Error("Prediction history reader closed");
		const worker = (this.#worker ??= this.#spawn());
		const id = this.#nextId++;
		const pending = Promise.withResolvers<HistoryPage>();
		this.#pending.set(id, pending);
		try {
			worker.postMessage({ id, path: this.path, after, limit } satisfies HistoryRequest);
			return await withTimeout(pending.promise, 30_000, "Prediction history read timed out");
		} finally {
			this.#pending.delete(id);
		}
	}

	#spawn(): Worker {
		const entry = workerHostEntry();
		const worker = entry
			? new Worker(entry, { type: "module", argv: [PREDICT_HISTORY_WORKER_ARG] })
			: new Worker(new URL("./history-worker.ts", import.meta.url).href, { type: "module" });
		worker.addEventListener("message", ({ data }: MessageEvent<HistoryReply>) => {
			const pending = this.#pending.get(data.id);
			if ("error" in data) pending?.reject(new Error(data.error));
			else pending?.resolve(data.page);
		});
		worker.addEventListener("error", (event: ErrorEvent) => {
			if (this.#worker === worker) this.#fail(new Error(event.message));
		});
		worker.addEventListener("close", () => {
			if (this.#worker === worker) this.#fail(new Error("Prediction history worker exited"));
		});
		return worker;
	}

	close(): void {
		this.#fail(new Error("Prediction history reader closed"));
		this.#worker = null;
	}

	#fail(error: Error): void {
		const worker = this.#worker;
		this.#worker = undefined;
		worker?.terminate();
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
	}
}

/** Exercise the bundled worker and its SQLite imports without opening the user's history. */
export async function smokeTestPredictionHistoryWorker(): Promise<void> {
	await using dir = await TempDir.create("omp-predict-smoke-");
	const history = new PredictionHistory(dir.join("history.db"));
	try {
		using db = new Database(history.path);
		db.run("CREATE TABLE history (id INTEGER PRIMARY KEY, prompt TEXT)");
		db.run("INSERT INTO history VALUES (1, 'smoke')");
		const page = await history.read(0, 1);
		if (page.cursor !== 1 || page.prompts[0] !== "smoke")
			throw new Error("Prediction history worker missed a prompt");
	} finally {
		history.close();
	}
}
