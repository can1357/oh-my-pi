/**
 * Mnemopi store worker thread: owns the SQLite connections of every bank the
 * process opens and serves their operations (`./store-protocol`), so recall,
 * retention and consolidation never block the TUI's event loop (#22061).
 * Spawned by `./bank` through the CLI host's `__omp_worker_mnemopi_store`
 * selector, or loaded directly outside a CLI host.
 *
 * Host callbacks in bank options (the memory LLM, API key resolvers, failure
 * notices) arrive as remote functions that run on main. The policy checks
 * Mnemopi calls synchronously while it embeds are marked `rpcSync` on main, so
 * they block this thread, never main, until main answers.
 */
import { MessagePort, parentPort } from "node:worker_threads";
import { installGlobalProxyFetch } from "@oh-my-pi/pi-ai/utils/proxy";
import type { Mnemopi } from "@oh-my-pi/pi-mnemopi";
import { logger } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { type RpcFrame, RpcLink, type RpcServe } from "../thread/rpc";
import { loadMnemopi } from "./module";
import {
	MNEMOPI_BANK_KIND,
	type MnemopiBankProtocol,
	type MnemopiRetentionCursorRow,
	type MnemopiStoreApi,
	type MnemopiStoreHostApi,
	type MnemopiStoreInit,
	type MnemopiStoredMemoryRow,
} from "./store-protocol";

// Hosted embedding and LLM requests run here; this realm has its own `fetch` to route through PI_PROXY.
installGlobalProxyFetch();

if (!parentPort) throw new Error("mnemopi store worker: missing parentPort");
const port = parentPort;

globalThis.addEventListener("unhandledrejection", event => {
	logger.error("Unhandled rejection in mnemopi store worker", { err: Reflect.get(event, "reason") });
});

/** Banks this worker opened; only these cross the link as bank proxies. */
const banks = new WeakSet<object>();

function isBank(value: unknown): value is Mnemopi {
	return typeof value === "object" && value !== null && banks.has(value);
}

function storedRow(row: unknown): MnemopiStoredMemoryRow | null {
	return typeof row === "object" && row !== null ? row : null;
}

const serveBank: RpcServe<Mnemopi, MnemopiBankProtocol> = {
	remember: (bank, memory, options) => bank.remember(memory, options),
	get: (bank, id) => storedRow(bank.get(id)),
	update: (bank, id, content, importance) => bank.update(id, content, importance),
	forget: (bank, id) => bank.forget(id),
	invalidate: (bank, id, replacementId) => bank.beam.invalidate(id, replacementId),
	recallEnhanced: (bank, query, limit, options) => bank.recallEnhanced(query, limit, options),
	embedQuery: async (bank, query) => {
		const vector = await bank.embedQuery(query);
		return vector && Array.from(vector);
	},
	formatContext: (bank, results, format) => bank.beam.formatContext(results, format),
	getStats: bank => bank.getStats(),
	retentionCursorRows: (bank, sessionId) => {
		using statement = bank.beam.db.prepare<MnemopiRetentionCursorRow, [string]>(`
			SELECT
				content,
				json_extract(metadata_json, '$.source_id') AS sourceId,
				CAST(json_extract(metadata_json, '$.retained_through_user_turn') AS INTEGER)
					AS retainedThroughUserTurn
			FROM working_memory
			WHERE source = 'coding-agent-transcript'
			  AND json_extract(metadata_json, '$.session_id') = ?
			ORDER BY rowid
		`);
		return statement.all(sessionId);
	},
	setBusyTimeout: (bank, timeoutMs) => {
		bank.beam.db.exec(`PRAGMA busy_timeout=${Math.max(1, Math.floor(timeoutMs))}`);
	},
	busyTimeout: bank => {
		using statement = bank.beam.db.prepare<{ timeout: number }, []>("PRAGMA busy_timeout");
		const row = statement.get();
		if (!row) throw new Error("PRAGMA busy_timeout answered no row");
		return row.timeout;
	},
	sleep: (bank, allSessions) => {
		if (allSessions) bank.sleepAllSessions(false);
		else bank.sleep(false);
	},
	flushExtractions: bank => bank.flushExtractions(),
	close: bank => {
		banks.delete(bank);
		bank.close();
	},
};

function isInit(value: unknown): value is MnemopiStoreInit {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "type") === "mnemopi-store-init" &&
		Reflect.get(value, "replyPort") instanceof MessagePort &&
		Reflect.get(value, "counter") instanceof SharedArrayBuffer
	);
}

function isFrame(value: unknown): value is RpcFrame {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "t") === "string";
}

let frameHandler: ((frame: RpcFrame) => void) | undefined;
let started = false;

function start(init: MnemopiStoreInit): void {
	const link = new RpcLink<MnemopiStoreApi, MnemopiStoreHostApi>(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				frameHandler = handler;
				return () => {
					if (frameHandler === handler) frameHandler = undefined;
				};
			},
		},
		{ name: "mnemopi-store↔main", sync: { port: init.replyPort, counter: new Int32Array(init.counter) } },
	);
	link.exportClass<Mnemopi, MnemopiBankProtocol>(MNEMOPI_BANK_KIND, isBank, serveBank);
	link.handle("ping", () => "pong");
	link.handle("open", async options => {
		const { Mnemopi } = await loadMnemopi();
		const bank = new Mnemopi(options);
		banks.add(bank);
		return bank;
	});
}

function dispatch(message: unknown): void {
	if (!started) {
		if (!isInit(message)) {
			logger.warn("Mnemopi store worker dropped a message received before init");
			return;
		}
		started = true;
		start(message);
		return;
	}
	if (isFrame(message)) frameHandler?.(message);
	else logger.warn("Mnemopi store worker dropped a non-RPC message");
}

// The CLI host buffered pre-spawn messages (it imports this module
// dynamically); loaded directly, this synchronous listener wins Bun's flush.
const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(dispatch);
else port.on("message", dispatch);
