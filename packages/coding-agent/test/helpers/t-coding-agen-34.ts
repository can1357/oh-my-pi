import { afterEach, beforeEach } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import { IrcBus } from "../../src/irc/bus";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import type { SubagentMainApi, SubagentWorkerApi } from "../../src/thread/protocol";
import { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import { type RpcApi, type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { runEach } from "./cleanup";

/**
 * Poll a condition fed by another thread (mirror patches, worker-side state). No in-process
 * clock reaches a real worker; this waits on the condition itself, never a guessed duration.
 */
export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await Bun.sleep(10);
	}
}

export function mirrorOf(session: AgentSessionHandle | null | undefined): RemoteAgentSession {
	if (!(session instanceof RemoteAgentSession)) throw new Error("expected a worker-homed session mirror on main");
	return session;
}

/** Each reset of the agent globals, in the order they run. */
const AGENT_GLOBAL_RESETS: ReadonlyArray<() => void> = [
	() => AgentLifecycleManager.resetGlobalForTests(),
	() => AgentRegistry.resetGlobalForTests(),
	() => IrcBus.resetGlobalForTests(),
];

function resetAgentGlobals(): void {
	for (const reset of AGENT_GLOBAL_RESETS) reset();
}

/**
 * Reset the agent registry, lifecycle, and IRC bus around every test of the calling file;
 * the returned list's cleanups run last-first after each test, before the resets, each step on
 * its own: one that throws skips none of the others. `teardownTimeoutMs`, when given, is the
 * timeout of that teardown.
 */
export function useAgentGlobals(teardownTimeoutMs?: number): Array<() => unknown> {
	const cleanups: Array<() => unknown> = [];
	beforeEach(resetAgentGlobals);
	afterEach(() => runEach([...cleanups.splice(0).reverse(), ...AGENT_GLOBAL_RESETS]), teardownTimeoutMs);
	return cleanups;
}

/**
 * Spawn the fixture at `url`, hand it the sync-reply port once it reports ready, and link it to
 * this (main) thread as `name`. Callers install handlers and boot it.
 */
export async function spawnLinkedWorker<
	Local extends RpcApi = SubagentMainApi,
	Remote extends RpcApi = SubagentWorkerApi,
>(url: URL, name: string): Promise<{ worker: Worker; link: RpcLink<Local, Remote> }> {
	const worker = new Worker(url.href, { type: "module" });
	const channel = new MessageChannel();
	const counter = new SharedArrayBuffer(4);
	const ready = Promise.withResolvers<void>();
	const onReady = (event: MessageEvent): void => {
		if (!event.data?.ready) return;
		worker.removeEventListener("message", onReady);
		ready.resolve();
	};
	worker.addEventListener("message", onReady);
	worker.postMessage({ sync: channel.port2, counter }, [channel.port2]);
	await ready.promise;
	const link = new RpcLink<Local, Remote>(
		{
			send: frame => worker.postMessage(frame),
			listen: handler => {
				const listener = (event: MessageEvent<RpcFrame>): void => handler(event.data);
				worker.addEventListener("message", listener);
				return () => worker.removeEventListener("message", listener);
			},
		},
		{ name, syncReplies: { port: channel.port1, counter: new Int32Array(counter) } },
	);
	return { worker, link };
}
