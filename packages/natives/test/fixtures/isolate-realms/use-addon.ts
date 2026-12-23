import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IpcConnection, IpcServer, ipcEndpoint, MessageCounter } from "../../../native/index.js";

export function makeCounter(): MessageCounter {
	return new MessageCounter({
		estimate: true,
		image: () => 0,
		frame: () => 0,
		demote: thinking => thinking,
		keepsThinking: () => true,
		json: value => JSON.stringify(value),
	});
}

/** Walks one message, through the env's interned keys and the counter's hooks. */
export function countOneMessage(counter: MessageCounter): number {
	const message = { role: "user", content: "a message to count" };
	return counter.count(message);
}

/** Sends one line over a local connection: a send corks and queues this env's flush. */
export async function sendOneLine(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-realm-"));
	try {
		const endpoint = ipcEndpoint(dir, "realm");
		const accepted = Promise.withResolvers<IpcConnection>();
		const server = await IpcServer.listen(endpoint, { framing: "lines" }, connection => accepted.resolve(connection));
		const client = await IpcConnection.connect(endpoint, { framing: "lines" });
		const peer = await accepted.promise;
		const received = Promise.withResolvers<string>();
		peer.start(received.resolve, () => {});
		client.send("a line");
		const line = await received.promise;
		client.destroy();
		peer.destroy();
		await server.close();
		return line;
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}
