import { MessageChannel, Worker } from "node:worker_threads";
import type { MnemopiOptions, RecallResult, RememberFacadeOptions, RememberInput } from "@oh-my-pi/pi-mnemopi";
import { isPiAiModel } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { logger, toError, withTimeout } from "@oh-my-pi/pi-utils";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { MNEMOPI_STORE_WORKER_ARG } from "../cli/worker-selectors";
import { SMOKE_TEST_TIMEOUT_MS } from "../subprocess/worker-client";
import { type RpcFrame, RpcLink, rpcSync } from "../thread/rpc";
import { isSubagentWorkerLog } from "../thread/worker-log";
import { mnemopiEmbedClient } from "./embed-client";
import type { MnemopiScopedMemoryHit } from "./state";
import {
	type MnemopiStoreApi,
	type MnemopiStoreBankOptions,
	type MnemopiStoreHostApi,
	type MnemopiStoreInit,
	type MnemopiStoreMaintenance,
} from "./store-protocol";

function transportBank({ db, embeddings, llm, ...options }: MnemopiOptions): MnemopiStoreBankOptions {
	if (db !== undefined) throw new Error("Mnemopi store worker owns its databases; supply dbPath instead of db");
	if (llm && typeof llm === "object" && !isPiAiModel(llm)) {
		const llmOptions = llm;
		const { allowRemote } = llmOptions;
		llm = { ...llmOptions, allowRemote: allowRemote && rpcSync(() => allowRemote.call(llmOptions)) };
	}
	if (!embeddings) return { ...options, llm, embeddings };
	const { provider, allowLocal, allowLocalLoad, allowRemote, onRequestFailed, ...embeddingOptions } = embeddings;
	const embed = typeof provider === "function" ? provider : provider?.embed;
	const available = typeof provider === "object" ? provider.available : undefined;
	return {
		...options,
		llm,
		embeddings: {
			...embeddingOptions,
			allowLocal: allowLocal && rpcSync(() => allowLocal.call(embeddings)),
			allowLocalLoad: allowLocalLoad && rpcSync(() => allowLocalLoad.call(embeddings)),
			allowRemote: allowRemote && rpcSync(url => allowRemote.call(embeddings, url)),
			onRequestFailed: onRequestFailed && rpcSync(failure => onRequestFailed.call(embeddings, failure)),
			provider: embed && {
				async embed(texts) {
					// The worker consumes the matrix, not the iterator. Collect on the owner of the provider.
					const rows: number[][] = [];
					for await (const batch of await embed.call(provider, texts)) {
						for (const row of batch) rows.push(row);
					}
					return rows;
				},
				available: available && (() => available.call(provider)),
			},
		},
	};
}

/** A session's async Mnemopi banks. SQLite handles and queries stay on this worker. */
export class MnemopiStoreWorker {
	#worker: Worker | undefined;
	#link: RpcLink<MnemopiStoreHostApi, MnemopiStoreApi> | undefined;
	#activeCalls = 0;
	#stopping: Promise<void> | undefined;

	async open(banks: readonly MnemopiOptions[]): Promise<void> {
		if (this.#stopping) throw new Error("Mnemopi store worker is closed");
		if (this.#worker) throw new Error("Mnemopi store worker can only be opened once");
		const options = banks.map(transportBank);
		const hostEntry = workerHostEntry();
		const worker = hostEntry
			? new Worker(hostEntry, { argv: [MNEMOPI_STORE_WORKER_ARG] })
			: new Worker(new URL("./store-worker.ts", import.meta.url));
		this.#worker = worker;
		const { port1, port2 } = new MessageChannel();
		const counter = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
		const onMessage = (data: unknown): void => {
			if (isSubagentWorkerLog(data)) {
				const { event } = data;
				logger.emitForeign({ ...event, context: { ...event.context, worker: "mnemopi-store" } });
			}
		};
		worker.on("message", onMessage);
		this.#link = new RpcLink(
			{
				send: frame => worker.postMessage(frame),
				listen: handler => {
					const onFrame = (data: RpcFrame) => {
						if (data && typeof data.t === "string") handler(data);
					};
					worker.on("message", onFrame);
					return () => worker.off("message", onFrame);
				},
			},
			{ name: "host↔mnemopi-store", syncReplies: { port: port1, counter: new Int32Array(counter) } },
		);
		this.#link.handle("openLocalModel", async (model, cacheDir) => {
			// Reuse the host's daemon tunnels and download activity, including in an SDK host.
			if (!(await mnemopiEmbedClient.initialize(model, cacheDir))) {
				throw new Error("mnemopi embedding server unavailable");
			}
			return (texts, batchSize) => mnemopiEmbedClient.embed(model, cacheDir, texts, batchSize);
		});
		worker.on("error", error => void this.#stop(`worker error: ${toError(error).message}`));
		worker.on("messageerror", () => void this.#stop("worker sent an undeliverable message"));
		worker.once("exit", code => {
			this.#link?.close(`worker exited with code ${code}`);
			port1.close();
			worker.off("message", onMessage);
		});
		try {
			worker.postMessage({ type: "mnemopi-store-init", replyPort: port2, counter } satisfies MnemopiStoreInit, [
				port2,
			]);
			await this.#call("open", options);
		} catch (error) {
			await this.#stop("worker failed to open");
			throw error;
		}
	}

	recall(bank: string, query: string, topK: number, embedDeadline?: AbortSignal): Promise<RecallResult[]> {
		return this.#call("recall", bank, query, topK, embedDeadline);
	}

	remember(bank: string, content: string | RememberInput, options: RememberFacadeOptions): Promise<string> {
		return this.#call("remember", bank, content, options);
	}

	retentionCursor(bank: string, sessionId: string): Promise<number> {
		return this.#call("retentionCursor", bank, sessionId);
	}

	hasMemories(banks: readonly string[], ids: readonly string[]): Promise<string[]> {
		return this.#call("hasMemories", banks, ids);
	}

	getMemories(banks: readonly string[], ids: readonly string[]): Promise<Array<MnemopiScopedMemoryHit | null>> {
		return this.#call("getMemories", banks, ids);
	}

	maintain(options: MnemopiStoreMaintenance): Promise<void> {
		return this.#call("maintain", options);
	}

	/** Stop immediately, rejecting in-flight calls; await worker exit before unlinking SQLite files. */
	close(): Promise<void> {
		if (this.#stopping) return this.#stopping;
		const worker = this.#worker;
		const link = this.#link;
		if (worker && link && !link.closed && this.#activeCalls === 0) {
			// Give idle banks an explicit close before termination so file release need not
			// depend on VM finalizers. Busy calls instead reject immediately on termination.
			worker.ref();
			this.#stopping = link
				.call("closeBanks")
				.catch(() => {})
				.then(async () => {
					link.close("closed");
					await worker.terminate();
				});
			return this.#stopping;
		}
		return this.#stop("closed");
	}

	async #call<K extends keyof MnemopiStoreApi>(
		method: K,
		...args: MnemopiStoreApi[K]["args"]
	): Promise<MnemopiStoreApi[K]["result"]> {
		const worker = this.#worker;
		const link = this.#link;
		if (!worker || !link) throw new Error("Mnemopi store worker is not open");
		if (this.#stopping) throw new Error("Mnemopi store worker is closed");
		if (link.closed) return link.call(method, ...args);
		if (this.#activeCalls++ === 0) worker.ref();
		try {
			return await link.call(method, ...args);
		} finally {
			if (--this.#activeCalls === 0 && !link.closed) worker.unref();
		}
	}

	#stop(reason: string): Promise<void> {
		this.#link?.close(reason);
		return (this.#stopping ??= this.#worker?.terminate().then(() => {}) ?? Promise.resolve());
	}
}

/** Distribution smoke test: use the CLI-hosted worker to write and recall a real SQLite row. */
export async function smokeTestMnemopiStoreWorker({ timeoutMs = SMOKE_TEST_TIMEOUT_MS } = {}): Promise<void> {
	const store = new MnemopiStoreWorker();
	const probe = async () => {
		const bank = "smoke";
		await store.open([{ bank, dbPath: ":memory:", channelId: bank, embeddings: false, llm: false }]);
		const id = await store.remember(bank, "The smoke probe stores an aquamarine token", { extract: false });
		const results = await store.recall(bank, "aquamarine", 5);
		if (!results.some(result => result.id === id)) throw new Error("Mnemopi store worker did not recall its write");
	};
	try {
		await withTimeout(probe(), timeoutMs, "Mnemopi store worker smoke test timed out");
	} finally {
		await store.close();
	}
}
