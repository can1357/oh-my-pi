import "../thread/worker-log-install";
import { MessagePort, parentPort } from "node:worker_threads";
import { installGlobalProxyFetch } from "@oh-my-pi/pi-ai/utils/proxy";
import { Mnemopi, setLocalModelInitializer } from "@oh-my-pi/pi-mnemopi";
import { isRecord } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { type RpcFrame, RpcLink } from "../thread/rpc";
import { findMnemopiMemory } from "./store-lookup";
import {
	type MnemopiStoreApi,
	type MnemopiStoreBankOptions,
	type MnemopiStoreHostApi,
	type MnemopiStoreInit,
	readMnemopiRetentionCursor,
	recallMnemopiBank,
} from "./store-protocol";

function openBank({ embeddings, ...options }: MnemopiStoreBankOptions): Mnemopi {
	if (!embeddings) return new Mnemopi({ ...options, embeddings });
	const { provider, ...embeddingOptions } = embeddings;
	return new Mnemopi({
		...options,
		embeddings: {
			...embeddingOptions,
			provider: provider && {
				async *embed(texts) {
					yield await provider.embed(texts);
				},
				available: provider.available,
			},
		},
	});
}

function start(port: MessagePort, init: MnemopiStoreInit): void {
	const banks = new Map<string, Mnemopi>();
	let open = false;
	const getBank = (bank: string): Mnemopi => {
		const memory = banks.get(bank);
		if (!memory) throw new Error(`Mnemopi store bank ${bank} is not open`);
		return memory;
	};
	const closeBanks = () => {
		for (const memory of banks.values()) memory.close();
		banks.clear();
	};
	const link = new RpcLink<MnemopiStoreApi, MnemopiStoreHostApi>(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				handleFrame = handler;
				return () => {
					handleFrame = undefined;
				};
			},
		},
		{ name: "mnemopi-store↔host", sync: { port: init.replyPort, counter: new Int32Array(init.counter) } },
	);
	setLocalModelInitializer(async ({ model, cacheDir }) => {
		const embed = await link.call("openLocalModel", model, cacheDir);
		return {
			async *embed(texts, batchSize) {
				yield await embed(texts, batchSize);
			},
		};
	});
	port.once("close", () => {
		link.close();
		closeBanks();
		init.replyPort.close();
	});
	link.handle("open", options => {
		if (open) throw new Error("Mnemopi store worker can only be opened once");
		open = true;
		try {
			for (const bankOptions of options) {
				const bank = bankOptions.bank ?? "default";
				if (banks.has(bank)) throw new Error(`Duplicate Mnemopi store bank ${bank}`);
				banks.set(bank, openBank(bankOptions));
			}
		} catch (error) {
			closeBanks();
			throw error;
		}
	});
	link.handle("recall", (bank, query, topK, deadline) =>
		recallMnemopiBank(getBank(bank), bank, query, topK, deadline),
	);
	link.handle("remember", (bank, content, options) => getBank(bank).remember(content, options));
	link.handle("retentionCursor", (bank, sessionId) => readMnemopiRetentionCursor(getBank(bank), sessionId));
	link.handle("hasMemories", (names, ids) => {
		const memories = names.map(getBank);
		return ids.filter(id => memories.some(memory => memory.get(id)));
	});
	link.handle("getMemories", (names, ids) => {
		const targets = names.map(bank => ({ bank, memory: getBank(bank) }));
		return ids.map(id => findMnemopiMemory(targets, id));
	});
	link.handle("maintain", async ({ flush, sleep }) => {
		const errors: unknown[] = [];
		for (const memory of banks.values()) {
			try {
				if (flush) await memory.flushExtractions();
				if (sleep === "session") memory.sleep(false);
				else if (sleep === "all") memory.sleepAllSessions(false);
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, "Mnemopi maintenance failed in multiple banks");
	});
	link.handle("closeBanks", closeBanks);
}

installGlobalProxyFetch();
if (!parentPort) throw new Error("Mnemopi store worker requires a parent port");
const port = parentPort;
let handleFrame: ((frame: RpcFrame) => void) | undefined;
const dispatch = (message: unknown): void => {
	if (!isRecord(message)) throw new Error("Invalid Mnemopi store worker message");
	if (isInit(message) && !handleFrame) {
		start(port, message);
	} else if (isFrame(message) && handleFrame) {
		handleFrame(message);
	} else {
		throw new Error("Mnemopi store worker received an unexpected message");
	}
};
const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(dispatch);
else port.on("message", dispatch);

function isInit(message: Record<string, unknown>): message is Record<string, unknown> & MnemopiStoreInit {
	return (
		message.type === "mnemopi-store-init" &&
		message.replyPort instanceof MessagePort &&
		message.counter instanceof SharedArrayBuffer
	);
}

function isFrame(message: Record<string, unknown>): message is Record<string, unknown> & RpcFrame {
	return typeof message.t === "string";
}
