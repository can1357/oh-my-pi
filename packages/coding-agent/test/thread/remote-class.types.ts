/**
 * Type-only contract of `remoteClass` (`src/thread/rpc.ts`). Checked by `bun check`: an
 * `@ts-expect-error` that stops erroring, or a member type that drifts, fails the check.
 */
import { type RemoteObject, remoteClass, type RpcMethod } from "@oh-my-pi/pi-coding-agent/thread/rpc";

type Protocol = {
	"ns.read": RpcMethod<[id: string], number>;
	"ns.size": RpcMethod<[], number>;
	"ns.peek": RpcMethod<[at?: number], number>;
	write: RpcMethod<[id: string, value: number], void>;
};

declare const remote: RemoteObject<Protocol>;
const forward = remoteClass<Protocol>();

// Modes map to the shapes their callers see.
class Proxy extends forward({ read: "call", readNow: ["callSync", "ns.read"], size: "get", peek: "get" }, "ns.") {}
const proxy = new Proxy(remote);
const read: Promise<number> = proxy.read("a");
const readNow: number = proxy.readNow("a");
const size: number = proxy.size;
// @ts-expect-error a getter is a value, not a method
proxy.size();
// @ts-expect-error forwarded arguments keep the protocol's types
proxy.read(1);

class Writer extends forward({ write: "notify" }) {}
// @ts-expect-error a notification returns nothing
const written: Promise<void> = new Writer(remote).write("a", 1);

// @ts-expect-error unknown protocol method
forward({ missing: "call" });
// @ts-expect-error renamed member whose target the protocol lacks
forward({ read: ["call", "ns.missing"] });
// @ts-expect-error the prefix is part of the protocol name
forward({ read: "call" });
// @ts-expect-error a getter sends no arguments, so its method must take none
forward({ read: "get" }, "ns.");

interface ReaderApi {
	read(id: string): Promise<number>;
	size: number;
}
// @ts-expect-error `implements` reports an API member the spec does not forward
class Partial extends forward({ read: "call" }, "ns.") implements ReaderApi {}
// @ts-expect-error `implements` reports a member forwarded with the wrong mode
class WrongMode extends forward({ read: "callSync", size: "get" }, "ns.") implements ReaderApi {}

export type { Partial, WrongMode };
export { read, readNow, size, written };
