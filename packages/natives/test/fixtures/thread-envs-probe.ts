/**
 * Three envs of the addon on this thread: each `process.dlopen` of the file runs the addon's init again, in a new env.
 * In each scenario the second env starts to install its entry in one of the addon's per-thread caches while the first
 * env's entry is there, and JS that runs at that point makes a call in the third env. Prints one JSON line. Plain
 * enough for Node as well as Bun:
 *
 *   node thread-envs-probe.ts <addon path> interned|flush
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { IpcConnection, IpcServer, MessageCounter, MessageCounterOptions } from "../../native/index.js";

interface Addon {
	MessageCounter: typeof MessageCounter;
	IpcServer: typeof IpcServer;
	IpcConnection: typeof IpcConnection;
	ipcEndpoint(dir: string, name: string): string;
}

const [addonPath, scenario] = process.argv.slice(2);

function load(): Addon {
	const addon = { exports: {} as Addon };
	process.dlopen(addon, addonPath);
	return addon.exports;
}

/** The second env's first count builds its interned keys; a setter on `Array.prototype` sees any assignment. */
function interned(): unknown {
	const options: MessageCounterOptions = {
		estimate: true,
		image: () => 0,
		frame: () => 0,
		demote: thinking => thinking,
		keepsThinking: () => true,
		json: value => JSON.stringify(value),
	};
	const [first, second, third] = [load(), load(), load()].map(addon => new addon.MessageCounter(options));
	const message = { role: "user", content: "8 bytes!" };
	first.count(message);
	let setterCalls = 0;
	let inner: number | undefined;
	Object.defineProperty(Array.prototype, 0, {
		configurable: true,
		set(this: unknown[], value: unknown) {
			setterCalls++;
			Object.defineProperty(this, 0, { value, writable: true, enumerable: true, configurable: true });
			if (setterCalls === 1) inner = third.count(message);
		},
	});
	try {
		return { outer: second.count(message), inner, setterCalls };
	} finally {
		delete Array.prototype[0];
	}
}

/** The second env's first send reads `globalThis.queueMicrotask` to cache it; a getter there runs at that point. */
async function flush(): Promise<unknown> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-natives-envs-"));
	const received: string[] = [];
	const all = Promise.withResolvers<void>();
	const servers: IpcServer[] = [];
	const connections: IpcConnection[] = [];
	const clients: IpcConnection[] = [];
	// Each env connects before the next loads: napi-rs makes an instance of a class only in a thread's newest env.
	for (const name of ["first", "second", "third"]) {
		const addon = load();
		const endpoint = addon.ipcEndpoint(dir, name);
		const accepted = Promise.withResolvers<IpcConnection>();
		servers.push(await addon.IpcServer.listen(endpoint, { framing: "lines" }, accepted.resolve));
		const client = await addon.IpcConnection.connect(endpoint, { framing: "lines" });
		const peer = await accepted.promise;
		peer.start(
			line => {
				received.push(line);
				if (received.length === 3) all.resolve();
			},
			() => {},
		);
		clients.push(client);
		connections.push(client, peer);
	}
	const [first, second, third] = clients;
	const original = Object.getOwnPropertyDescriptor(globalThis, "queueMicrotask");
	const builtin = globalThis.queueMicrotask;
	let firstFlush: (() => void) | undefined;
	let getterCalls = 0;
	try {
		// The first env caches the function it finds here, and hands it its flush.
		Object.defineProperty(globalThis, "queueMicrotask", {
			configurable: true,
			value: (callback: () => void) => {
				firstFlush ??= callback;
				builtin(callback);
			},
		});
		first.send("first");
		await Promise.resolve();
		Object.defineProperty(globalThis, "queueMicrotask", {
			configurable: true,
			get() {
				getterCalls++;
				if (getterCalls === 1) {
					// Writes the corked bytes, so the third env's send queues a flush of its own.
					firstFlush?.();
					third.send("third");
				}
				return builtin;
			},
		});
		second.send("second");
	} finally {
		if (original) Object.defineProperty(globalThis, "queueMicrotask", original);
	}
	await all.promise;
	for (const connection of connections) connection.destroy();
	for (const server of servers) await server.close();
	await fs.rm(dir, { recursive: true, force: true });
	return { received: received.toSorted(), getterCalls };
}

console.log(JSON.stringify(scenario === "flush" ? await flush() : interned()));
