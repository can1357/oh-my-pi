import { parentPort } from "node:worker_threads";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { openSqliteReader } from "@oh-my-pi/pi-utils/sqlite";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";

export interface HistoryRequest {
	id: number;
	path: string;
	after: number;
	limit: number;
}

export interface HistoryPage {
	cursor: number;
	prompts: string[];
}

export type HistoryReply = { id: number; page: HistoryPage } | { id: number; error: string };

if (!parentPort) throw new Error("prediction history worker: missing parentPort");
const port = parentPort;

function readPage({ path, after, limit }: HistoryRequest): HistoryPage {
	let reader;
	try {
		reader = openSqliteReader(path);
	} catch (error) {
		if (!isEnoent(error)) logger.debug("text-predict: history unavailable", { error: String(error) });
		return { cursor: after, prompts: [] };
	}
	using db = reader;
	const rows = db
		.query<{ id: number; prompt: string }, [number, number]>(
			"SELECT id, prompt FROM history WHERE id > ? AND typeof(prompt) = 'text' ORDER BY id LIMIT ?",
		)
		.all(after, limit);
	return { cursor: rows.at(-1)?.id ?? after, prompts: rows.map(row => row.prompt) };
}

function receive(data: unknown): void {
	if (
		!isRecord(data) ||
		typeof data.id !== "number" ||
		typeof data.path !== "string" ||
		typeof data.after !== "number" ||
		typeof data.limit !== "number"
	) {
		throw new Error("prediction history worker: malformed request");
	}
	const { id, path, after, limit } = data;
	try {
		port.postMessage({ id, page: readPage({ id, path, after, limit }) } satisfies HistoryReply);
	} catch (error) {
		port.postMessage({ id, error: String(error) } satisfies HistoryReply);
	}
}

const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(receive);
else port.on("message", receive);
