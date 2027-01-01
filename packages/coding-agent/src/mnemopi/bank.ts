/**
 * Main-thread handles on Mnemopi banks. Every bank lives on the store worker
 * (`./store-worker`), which owns the SQLite connections, so recall, retention
 * and consolidation run off the TUI's event loop: a large or slow store can
 * delay a memory, never typing (#22061).
 *
 * One worker serves the whole process. It is unref'd while idle and ref'd
 * while a call is in flight, so a pending write keeps the process alive and an
 * idle worker never does. A bank reopens on a fresh worker after its worker
 * dies.
 */
import type {
	MemoryFacadeStats,
	MnemopiOptions,
	RecallResult,
	RememberFacadeOptions,
	RememberInput,
} from "@oh-my-pi/pi-mnemopi";
import { logger } from "@oh-my-pi/pi-utils";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { MNEMOPI_STORE_WORKER_ARG } from "../cli/worker-selectors";
import { type RpcFrame, RpcLink, remoteClass } from "../thread/rpc";
import {
	MNEMOPI_BANK_KIND,
	type MnemopiBankProtocol,
	type MnemopiRecallOptions,
	type MnemopiRetentionCursorRow,
	type MnemopiStoreApi,
	type MnemopiStoreHostApi,
	type MnemopiStoreInit,
	type MnemopiStoredMemoryRow,
} from "./store-protocol";

const SMOKE_TEST_TIMEOUT_MS = 30_000;

/** A bank the store worker opened, as main sees it. */
class RemoteMnemopiBank extends remoteClass<MnemopiBankProtocol>()({
	remember: "call",
	get: "call",
	update: "call",
	forget: "call",
	invalidate: "call",
	recallEnhanced: "call",
	embedQuery: "call",
	formatContext: "call",
	getStats: "call",
	retentionCursorRows: "call",
	setBusyTimeout: "call",
	busyTimeout: "call",
	sleep: "call",
	flushExtractions: "call",
	close: "call",
}) {}

function isFrame(value: unknown): value is RpcFrame {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "t") === "string";
}

function spawnStoreWorker(): Worker {
	const hostEntry = workerHostEntry();
	return hostEntry
		? new Worker(hostEntry, { type: "module", argv: [MNEMOPI_STORE_WORKER_ARG] })
		: new Worker(new URL("./store-worker.ts", import.meta.url).href, { type: "module" });
}

/** One store worker thread and its RPC link. */
class MnemopiStoreWorker {
	readonly link: RpcLink<MnemopiStoreHostApi, MnemopiStoreApi>;
	readonly #worker: Worker;
	#inFlight = 0;
	#exitReason: string | undefined;

	constructor() {
		const worker = spawnStoreWorker();
		this.#worker = worker;
		worker.unref();
		const channel = new MessageChannel();
		const counter = new SharedArrayBuffer(4);
		let frames: ((frame: RpcFrame) => void) | undefined;
		worker.addEventListener("message", (event: MessageEvent) => {
			if (isFrame(event.data)) frames?.(event.data);
		});
		this.link = new RpcLink<MnemopiStoreHostApi, MnemopiStoreApi>(
			{
				send: frame => worker.postMessage(frame),
				listen: handler => {
					frames = handler;
					return () => {
						if (frames === handler) frames = undefined;
					};
				},
			},
			{ name: "main↔mnemopi-store", syncReplies: { port: channel.port1, counter: new Int32Array(counter) } },
		);
		this.link.importClass<RemoteMnemopiBank, MnemopiBankProtocol>(
			MNEMOPI_BANK_KIND,
			remote => new RemoteMnemopiBank(remote),
		);
		worker.addEventListener("error", event => {
			this.#die(`crashed: ${event.error instanceof Error ? event.error.message : event.message}`);
		});
		worker.addEventListener("messageerror", () => this.#die("sent an undeliverable message"));
		worker.addEventListener("close", event => this.#die(`exited with code ${event.code}`));
		const init: MnemopiStoreInit = { type: "mnemopi-store-init", replyPort: channel.port2, counter };
		worker.postMessage(init, [channel.port2]);
	}

	get alive(): boolean {
		return this.#exitReason === undefined;
	}

	/** Runs `call` with the worker ref'd, so the process waits for the worker's answer. */
	async hold<T>(call: () => Promise<T>): Promise<T> {
		if (this.#inFlight++ === 0) this.#worker.ref();
		try {
			return await call();
		} finally {
			if (--this.#inFlight === 0) this.#worker.unref();
		}
	}

	async open(options: MnemopiOptions): Promise<RemoteMnemopiBank> {
		const bank = await this.hold(() => this.link.call("open", options));
		if (!(bank instanceof RemoteMnemopiBank)) throw new Error("Mnemopi store worker answered open without a bank");
		return bank;
	}

	terminate(): void {
		this.#die("terminated");
		this.#worker.terminate();
	}

	#die(reason: string): void {
		if (this.#exitReason !== undefined) return;
		this.#exitReason = reason;
		if (reason !== "terminated") logger.error("Mnemopi store worker died", { reason });
		this.link.close(`Mnemopi store worker ${reason}`);
	}
}

let storeWorker: MnemopiStoreWorker | undefined;

/** The process's store worker, spawned on first use and again after the previous one died. */
function currentStoreWorker(): MnemopiStoreWorker {
	if (!storeWorker?.alive) storeWorker = new MnemopiStoreWorker();
	return storeWorker;
}

/**
 * A Mnemopi bank opened on the store worker. Opening starts at construction and
 * every operation waits for it, so an open failure rejects the operations; see
 * {@link opened} to surface it up front. After the worker dies, the next
 * operation reopens the bank on a fresh worker.
 */
export class MnemopiBank {
	readonly #options: MnemopiOptions;
	#opened: { worker: MnemopiStoreWorker; bank: Promise<RemoteMnemopiBank> } | undefined;
	#closed = false;

	/** `options` cross to the worker: host callbacks become remote functions, run on this thread. */
	constructor(options: MnemopiOptions) {
		this.#options = options;
		this.#open();
	}

	/** The SQLite file the bank stores in, as passed to open it. */
	get dbPath(): string | undefined {
		return this.#options.dbPath;
	}

	/** Resolves once the bank is open; rejects with the reason it could not open. */
	async opened(): Promise<void> {
		await this.#open().bank;
	}

	remember(memory: string | RememberInput, options: RememberFacadeOptions = {}): Promise<string> {
		return this.#run(bank => bank.remember(memory, options));
	}

	get(id: string): Promise<MnemopiStoredMemoryRow | null> {
		return this.#run(bank => bank.get(id));
	}

	update(id: string, content: string | null, importance: number | null): Promise<boolean> {
		return this.#run(bank => bank.update(id, content, importance));
	}

	forget(id: string): Promise<boolean> {
		return this.#run(bank => bank.forget(id));
	}

	invalidate(id: string, replacementId: string | null): Promise<boolean> {
		return this.#run(bank => bank.invalidate(id, replacementId));
	}

	recallEnhanced(query: string, limit: number, options: MnemopiRecallOptions = {}): Promise<RecallResult[]> {
		return this.#run(bank => bank.recallEnhanced(query, limit, options));
	}

	/** The query vector recall would derive; null when embeddings are off or failed. */
	embedQuery(query: string): Promise<number[] | null> {
		return this.#run(bank => bank.embedQuery(query));
	}

	formatContext(results: readonly RecallResult[], format: "bullet" | "json"): Promise<string> {
		return this.#run(bank => bank.formatContext(results, format));
	}

	getStats(): Promise<MemoryFacadeStats> {
		return this.#run(bank => bank.getStats());
	}

	/** The coding-agent transcript rows retained for `sessionId`, oldest first. */
	retentionCursorRows(sessionId: string): Promise<MnemopiRetentionCursorRow[]> {
		return this.#run(bank => bank.retentionCursorRows(sessionId));
	}

	/** Sets the SQLite busy timeout on the bank's connection, in milliseconds, rounded down to at least 1 ms. */
	setBusyTimeout(timeoutMs: number): Promise<void> {
		return this.#run(bank => bank.setBusyTimeout(timeoutMs));
	}

	/**
	 * The busy timeout set on the bank's connection, in milliseconds, as `PRAGMA busy_timeout` reports it.
	 * Only tests call it, to check the bound `dispose` sets: the connection lives on the store worker.
	 */
	busyTimeout(): Promise<number> {
		return this.#run(bank => bank.busyTimeout());
	}

	/** Consolidates age-eligible working memory of the bank's session, or of every session. */
	sleep(options: { allSessions?: boolean } = {}): Promise<void> {
		return this.#run(bank => bank.sleep(options.allSessions === true));
	}

	/** Waits for the bank's background fact extraction. */
	flushExtractions(): Promise<void> {
		return this.#run(bank => bank.flushExtractions());
	}

	/** Closes the bank's connections; later operations reject. */
	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		const opened = this.#opened;
		if (!opened?.worker.alive) return;
		const bank = await opened.bank.catch(() => undefined);
		if (bank) await opened.worker.hold(() => bank.close());
	}

	#open(): { worker: MnemopiStoreWorker; bank: Promise<RemoteMnemopiBank> } {
		const worker = currentStoreWorker();
		if (this.#opened?.worker === worker) return this.#opened;
		const bank = worker.open(this.#options);
		// The operation awaiting the bank reports an open failure; an unawaited open must not.
		bank.catch(() => {});
		this.#opened = { worker, bank };
		return this.#opened;
	}

	async #run<T>(operation: (bank: RemoteMnemopiBank) => Promise<T>): Promise<T> {
		if (this.#closed) throw new Error("Mnemopi bank is closed.");
		const { worker, bank } = this.#open();
		const remote = await bank;
		return worker.hold(() => operation(remote));
	}
}

/** `omp --smoke-test` probe: spawn the store worker through the CLI host, ping, expect `pong`. */
export async function smokeTestMnemopiStoreWorker({
	timeoutMs = SMOKE_TEST_TIMEOUT_MS,
}: {
	timeoutMs?: number;
} = {}): Promise<void> {
	const worker = new MnemopiStoreWorker();
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => timeout.reject(new Error(`mnemopi store worker did not pong within ${timeoutMs}ms`)),
		timeoutMs,
	);
	try {
		const answer = await Promise.race([worker.hold(() => worker.link.call("ping")), timeout.promise]);
		if (answer !== "pong") throw new Error(`mnemopi store worker: expected pong, got ${JSON.stringify(answer)}`);
	} finally {
		clearTimeout(timer);
		worker.terminate();
	}
}
