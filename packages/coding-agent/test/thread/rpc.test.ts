import { afterEach, describe, expect, it } from "bun:test";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import type { CounterProtocol, FixtureMainApi, FixtureWorkerApi } from "../fixtures/rpc-link-worker";
import {
	RpcClosedError,
	type RpcApi,
	RpcEncodeError,
	type RpcEndpoint,
	type RpcFrame,
	RpcLink,
	type RpcMethod,
	registerRpcError,
	rpcLossy,
	rpcSync,
} from "../../src/thread/rpc";
import { spawnLinkedWorker } from "../helpers/t-coding-agen-34";

class FixtureFailure extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FixtureFailure";
	}
}
registerRpcError("FixtureFailure", message => new FixtureFailure(message));

class Token {
	constructor(readonly id: string) {}
}

class Counter {
	count = 0;
}

/** Exported under its own kind, so the worker builds a `remoteClass` proxy for it. */
class Tally {
	count = 0;
}

let worker: Worker | undefined;
let channel: MessageChannel | undefined;

afterEach(() => {
	worker?.terminate();
	worker = undefined;
	channel?.port1.close();
	channel = undefined;
});

type LossyOwnerApi = { target: RpcMethod<[], (...args: unknown[]) => unknown> };

function portEndpoint(port: MessagePort): RpcEndpoint {
	return {
		send: frame => port.postMessage(frame),
		listen: handler => {
			const listener = (frame: RpcFrame): void => handler(frame);
			port.on("message", listener);
			return () => port.off("message", listener);
		},
	};
}

/** Two links on this thread; returns the importer's proxy for `fn`, exported by the other link. */
async function importLossy(fn: (...args: unknown[]) => void): Promise<(...args: unknown[]) => unknown> {
	const pair = new MessageChannel();
	channel = pair;
	const owner = new RpcLink<LossyOwnerApi, RpcApi>(portEndpoint(pair.port1), { name: "owner" });
	const importer = new RpcLink<RpcApi, LossyOwnerApi>(portEndpoint(pair.port2), { name: "importer" });
	owner.handle("target", () => rpcLossy(fn));
	return importer.call("target");
}

async function startFixture(): Promise<{
	link: RpcLink<FixtureMainApi, FixtureWorkerApi>;
	log: string[];
	tokens: Map<string, Token>;
}> {
	const spawned = await spawnLinkedWorker<FixtureMainApi, FixtureWorkerApi>(
		new URL("../fixtures/rpc-link-worker.ts", import.meta.url),
		"test",
	);
	worker = spawned.worker;
	const link = spawned.link;
	const log: string[] = [];
	const tokens = new Map<string, Token>();
	link.codec<Token>({
		kind: "token",
		is: (value): value is Token => value instanceof Token,
		encode: token => token.id,
		decode: data => {
			const id = String(data);
			let token = tokens.get(id);
			if (!token) {
				token = new Token(id);
				tokens.set(id, token);
			}
			return token;
		},
	});
	link.handle("add", (a, b) => a + b);
	link.onNotify("log", line => {
		log.push(line);
	});
	link.handle("entries", () => [...log]);
	link.handle("fail", () => {
		const error = new FixtureFailure("main refused");
		// Retry/rotation policy classifies errors by a hidden id; it must survive the hop.
		Object.defineProperty(error, "errorId", { value: 7, enumerable: false });
		throw error;
	});
	link.handle("echoToken", token => token);
	link.handle("echo", value => value);
	link.exportClass<Counter, CounterProtocol>("counter", (value): value is Counter => value instanceof Counter, {
		increment: (counter, by) => {
			counter.count += by;
		},
		value: counter => counter.count,
	});
	link.handle("callBack", async callback => Number(await callback(4)));
	return { link, log, tokens };
}

describe("RpcLink", () => {
	it("round-trips worker calls: sync after notifications, error classes, abort reasons, callbacks, codecs", async () => {
		const { link } = await startFixture();
		// A worker's sync call is served after every notification it sent earlier.
		expect(await link.call("syncAfterNotify")).toEqual(["first", "second"]);
		expect(await link.call("syncAdd", 2, 40)).toBe(42);
		// Registered error classes thrown by the remote handler are rebuilt, hidden id included.
		expect(await link.call("callMainFailure")).toEqual({
			name: "FixtureFailure",
			message: "main refused",
			errorId: 7,
			idEnumerable: false,
		});
		const controller = new AbortController();
		const observed = link.call("waitForAbort", controller.signal);
		controller.abort(new DOMException("stop now", "AbortError"));
		expect(await observed).toEqual({ name: "AbortError", message: "stop now" });
		// A worker calls a main function synchronously only when it is marked sync.
		expect(
			await link.call(
				"callbackKind",
				rpcSync((value: number) => value + 1),
			),
		).toBe("sync");
		expect(await link.call("callbackKind", (value: number) => value + 1)).toBe("async");
		expect(await link.call("passCallback")).toBe(40);
		// A codec value decodes back to the sender's canonical object.
		expect(await link.call("tokenRoundTrip")).toBe(true);
	});

	it("serves exported objects through one canonical proxy that travels back as the original", async () => {
		const { link } = await startFixture();
		const counter = new Counter();
		// The worker echoes its proxy to main; main must see the proxy decode back to its own counter.
		const seen: unknown[] = [];
		link.handle("echo", value => {
			seen.push(value);
			return value;
		});
		expect(await link.call("bumpCounter", counter)).toEqual({ value: 5, sameOnMain: true });
		expect(seen).toEqual([counter]);
		expect(counter.count).toBe(5);
	});

	it("forwards remoteClass members in link order, reads getters live, and keeps the handle private", async () => {
		const { link } = await startFixture();
		link.exportClass<Tally, CounterProtocol>("forwarded-counter", (value): value is Tally => value instanceof Tally, {
			increment: (counter, by) => {
				counter.count += by;
			},
			value: counter => counter.count,
		});
		const counter = new Tally();
		// The getter sees the notification sent just before it; nothing on the proxy exposes the remote.
		expect(await link.call("bumpForwarded", counter)).toEqual({ before: 5, after: 6, exposesRemote: false });
		expect(counter.count).toBe(6);
	});

	it("returns a main function as the same object and refuses class instances without a codec", async () => {
		const { link } = await startFixture();
		const fn = (): number => 1;
		expect(await link.call("returnArg", fn)).toBe(fn);
		class Live {
			readonly handle = 1;
		}
		await expect(link.call("accept", new Live())).rejects.toBeInstanceOf(RpcEncodeError);
	});

	it("delivers one object passed in several lossy argument positions as one object", async () => {
		const received: unknown[][] = [];
		const target = await importLossy((...args) => {
			received.push(args);
		});
		class Box {
			constructor(readonly inner: object) {}
		}
		const shared = { n: 1 };
		const box = new Box(shared);
		await target(shared, shared, box, box);
		const [first, second, boxA, boxB] = received[0] ?? [];
		expect(first).toEqual({ n: 1 });
		expect(second).toBe(first);
		expect(boxB).toBe(boxA);
		expect(Reflect.get(boxA ?? {}, "inner")).toBe(first);
	});

	it("copies an own __proto__ field as data in lossy arguments", async () => {
		const received: unknown[][] = [];
		const target = await importLossy((...args) => {
			received.push(args);
		});
		class Holder {
			constructor() {
				Object.defineProperty(this, "__proto__", {
					value: { fromClass: true },
					enumerable: true,
					writable: true,
					configurable: true,
				});
			}
		}
		const parsed: unknown = JSON.parse('{"__proto__":{"fromJson":true},"ok":1}');
		await target(parsed, new Holder());
		const [record, holder] = received[0] ?? [];
		const expectOwnProtoField = (value: unknown, field: object): void => {
			if (typeof value !== "object" || value === null) throw new Error("argument did not arrive as an object");
			expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
			expect(Object.getOwnPropertyDescriptor(value, "__proto__")?.value).toEqual(field);
		};
		expectOwnProtoField(record, { fromJson: true });
		expectOwnProtoField(holder, { fromClass: true });
		expect(Reflect.get(record ?? {}, "ok")).toBe(1);
	});

	it("round-trips user records carrying the __rpc marker key", async () => {
		const markers = ["fn", "sig", "p", "obj", "back", "err", "codec", "graph", "esc", "arbitrary"];
		const sample = (): unknown => ({
			top: markers.map(marker => ({ __rpc: marker, id: 1, kind: "k", v: [1], data: { __rpc: marker } })),
			nested: { deep: [{ __rpc: "fn", sync: true, lossy: false, id: 0 }] },
		});
		const pair = new MessageChannel();
		channel = pair;
		type EchoApi = { echo: RpcMethod<[unknown], unknown> };
		const owner = new RpcLink<EchoApi, RpcApi>(portEndpoint(pair.port1), { name: "owner" });
		const caller = new RpcLink<RpcApi, EchoApi>(portEndpoint(pair.port2), { name: "caller" });
		const seen: unknown[] = [];
		owner.handle("echo", value => {
			seen.push(value);
			return value;
		});
		for (const marker of markers) {
			const record = { __rpc: marker, payload: 1 };
			expect(await caller.call("echo", record)).toEqual({ __rpc: marker, payload: 1 });
		}
		expect(await caller.call("echo", sample())).toEqual(sample());
		expect(seen.at(-1)).toEqual(sample());

		const received: unknown[][] = [];
		const target = await importLossy((...args) => {
			received.push(args);
		});
		await target(sample(), { __rpc: "obj", id: 7 });
		expect(received[0]).toEqual([sample(), { __rpc: "obj", id: 7 }]);
		// Shared and cyclic marker-bearing records take the graph decode path.
		const shared: Record<string, unknown> = { __rpc: "back", id: 3 };
		shared.self = shared;
		await target(shared, { ref: shared });
		const [graphFirst, graphSecond] = received[1] ?? [];
		expect(Reflect.get(graphFirst ?? {}, "__rpc")).toBe("back");
		expect(Reflect.get(graphFirst ?? {}, "self")).toBe(graphFirst);
		expect(Reflect.get(graphSecond ?? {}, "ref")).toBe(graphFirst);
	});

	it("settles a promise passed several times while pending, and again after it settled", async () => {
		const pair = new MessageChannel();
		channel = pair;
		type OwnerApi = { written: RpcMethod<[], { settled: Promise<string> }> };
		const owner = new RpcLink<OwnerApi, RpcApi>(portEndpoint(pair.port1), { name: "owner" });
		const importer = new RpcLink<RpcApi, OwnerApi>(portEndpoint(pair.port2), { name: "importer" });
		const { promise, resolve } = Promise.withResolvers<string>();
		owner.handle("written", () => ({ settled: promise }));

		const first = await importer.call("written");
		const second = await importer.call("written");
		resolve("head");

		expect(await Promise.all([first.settled, second.settled])).toEqual(["head", "head"]);
		expect(await (await importer.call("written")).settled).toBe("head");
	});

	it("rejects pending calls when the link closes", async () => {
		const { link } = await startFixture();
		const pending = link.call("hang");
		link.close("worker exited");
		await expect(pending).rejects.toBeInstanceOf(RpcClosedError);
	});
});
