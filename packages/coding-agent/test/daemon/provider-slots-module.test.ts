/**
 * The daemon `provider-slots` module: its unit runs in this process behind
 * in-memory tunnels, one {@link DaemonProviderSlots} per simulated process.
 */
import { describe, expect, it, vi } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import {
	__providerInFlightForTesting,
	configureProviderSlotBroker,
	hasProviderSlotBroker,
	type ProviderSlotAcquireOptions,
	streamSimple,
} from "@oh-my-pi/pi-ai/stream";
import {
	DaemonProviderSlots,
	installDaemonProviderSlotBroker,
	PROVIDER_SLOTS_KIND,
	type ProviderSlotsDaemon,
	providerSlotsModule,
} from "../../src/daemon/modules/provider-slots";
import type { DaemonModule, ModuleTunnel, ModuleUnit } from "../../src/daemon/module";
import type { DaemonTunnel, UnitSnapshot } from "../../src/daemon/protocol";
import { delivered, LocalModuleDaemon } from "../fixtures/local-module-daemon";

/** One simulated process's slots on `daemon`. */
function processSlots(daemon: LocalModuleDaemon): DaemonProviderSlots {
	return new DaemonProviderSlots({ connect: async () => daemon, key: () => "config-root" });
}

/**
 * Acquire as the dispatcher does: pass options so the broker installs its
 * dispatch checkpoint, and invoke it once admitted — a request that streams
 * marks itself dispatched exactly like acquireProviderSlot does.
 */
async function dispatchedAcquire(
	client: DaemonProviderSlots,
	provider: string,
	limit: number,
	options: ProviderSlotAcquireOptions = {},
): Promise<() => void> {
	const release = await client.acquire(provider, limit, undefined, options);
	options.onDispatch?.();
	return release;
}

/** Ask for a slot from a new process and record when it was granted, once the request is delivered. */
async function take(
	daemon: LocalModuleDaemon,
	limit: number,
	signal?: AbortSignal,
	options?: { scope?: string; priority?: number },
	provider = "openai",
): Promise<{ granted: boolean; release: Promise<() => void> }> {
	const taken = { granted: false, release: Promise.resolve(() => {}) };
	taken.release = processSlots(daemon)
		.acquire(provider, limit, signal, options)
		.then(release => {
			taken.granted = true;
			return release;
		});
	await delivered();
	return taken;
}

describe("daemon provider slots", () => {
	it("runs at most the limit across processes and grants waiters in the order they asked", async () => {
		const daemon = new LocalModuleDaemon(providerSlotsModule);
		const first = await processSlots(daemon).acquire("openai", 2);
		const second = await processSlots(daemon).acquire("openai", 2);
		const third = await take(daemon, 2);
		const fourth = await take(daemon, 2);
		expect([third.granted, fourth.granted]).toEqual([false, false]);
		// Other providers have slots of their own.
		(await processSlots(daemon).acquire("anthropic", 1))();

		first();
		await delivered();
		expect([third.granted, fourth.granted]).toEqual([true, false]);
		second();
		await delivered();
		expect(fourth.granted).toBe(true);
	});

	it("lets a request with a higher limit pass one waiting under a lower", async () => {
		const daemon = new LocalModuleDaemon(providerSlotsModule);
		const running = await processSlots(daemon).acquire("openai", 2);
		const strict = await take(daemon, 1);
		const lenient = await take(daemon, 2);
		expect([strict.granted, lenient.granted]).toEqual([false, true]);

		running();
		(await lenient.release)();
		await delivered();
		expect(strict.granted).toBe(true);
	});

	it("gives back the slots of a process that goes away", async () => {
		const daemon = new LocalModuleDaemon(providerSlotsModule);
		await processSlots(daemon).acquire("openai", 1);
		const waiting = await take(daemon, 1);
		expect(waiting.granted).toBe(false);

		// The holder's process exited: its tunnel closed without a release.
		daemon.tunnels[0].close();
		await delivered();
		expect(waiting.granted).toBe(true);
	});

	it("withdraws an aborted request so the next one in line gets the slot", async () => {
		const daemon = new LocalModuleDaemon(providerSlotsModule);
		const held = await processSlots(daemon).acquire("openai", 1);
		const controller = new AbortController();
		const aborted = await take(daemon, 1, controller.signal);
		const next = await take(daemon, 1);

		controller.abort(new Error("user cancelled"));
		await expect(aborted.release).rejects.toThrow("user cancelled");
		held();
		await delivered();
		expect(next.granted).toBe(true);
	});

	it("counts the requests still running on the unit that replaces a stopped one", async () => {
		const daemon = new LocalModuleDaemon(providerSlotsModule);
		// The running request dispatches like the real dispatcher does, so the
		// replacement unit adopts it as running.
		const running = await dispatchedAcquire(processSlots(daemon), "openai", 1);
		const waiting = await take(daemon, 1);

		// The daemon stops the unit (upgrade): the waiter goes ahead, and the survivor
		// reattaches to the next unit with its running request.
		await daemon.stop();
		await delivered();
		expect(waiting.granted).toBe(true);
		(await waiting.release)();
		const later = await take(daemon, 1);
		expect(later.granted).toBe(false);

		running();
		await delivered();
		expect(later.granted).toBe(true);
	});

	it("goes ahead without a daemon and does not look for one again right away", async () => {
		const connect = vi.fn(async (): Promise<ProviderSlotsDaemon | undefined> => undefined);
		const offline = new DaemonProviderSlots({ connect, key: () => "config-root" });

		(await offline.acquire("openai", 1))();
		(await offline.acquire("openai", 1))();
		expect(connect).toHaveBeenCalledTimes(1);
	});

	it("runs different credential scopes in parallel and serializes within one scope", async () => {
		const daemon = new LocalModuleDaemon(providerSlotsModule);
		const scopeA = { scope: "shared:coralbricks-subscription:a" };
		const scopeB = { scope: "shared:coralbricks-subscription:b" };
		const first = await take(daemon, 1, undefined, scopeA, "coralbricks-subscription");
		const other = await take(daemon, 1, undefined, scopeB, "coralbricks-subscription");
		const queued = await take(daemon, 1, undefined, scopeA, "coralbricks-subscription");
		expect([first.granted, other.granted, queued.granted]).toEqual([true, true, false]);

		first.release.then(release => release());
		await delivered();
		expect(queued.granted).toBe(true);
		(await other.release)();
		(await queued.release)();
	});

	it("accepts a v1 acquire without a lane and shares the derived lane with a new client", async () => {
		const daemon = new LocalModuleDaemon(providerSlotsModule);
		await daemon.open({ kind: PROVIDER_SLOTS_KIND, scope: { kind: "global" }, key: "config-root" });
		const raw = await daemon.attach();
		const granted = Promise.withResolvers<number>();
		const decoder = new TextDecoder();
		raw.start(
			chunk => {
				for (const line of decoder.decode(chunk).trim().split("\n")) {
					if (!line) continue;
					const message = JSON.parse(line) as { t?: string; id?: number };
					if (message.t === "granted" && message.id !== undefined) granted.resolve(message.id);
				}
			},
			() => {},
		);
		raw.send(`${JSON.stringify({ t: "acquire", id: 7, provider: "openai", limit: 1 })}\n`);
		expect(await granted.promise).toBe(7);

		let clientGranted = false;
		const waiting = processSlots(daemon).acquire("openai", 1);
		void waiting.then(() => {
			clientGranted = true;
		});
		await delivered();
		expect(clientGranted).toBe(false);

		raw.send(`${JSON.stringify({ t: "release", id: 7 })}\n`);
		await delivered();
		expect(clientGranted).toBe(true);
		(await waiting)();
		raw.close();
	});

	it("goes ahead with a scoped lane without a daemon instead of refusing", async () => {
		const connect = vi.fn(async (): Promise<ProviderSlotsDaemon | undefined> => undefined);
		const offline = new DaemonProviderSlots({ connect, key: () => "config-root" });
		const scope = { scope: "shared:coralbricks-subscription:a" };

		(await offline.acquire("coralbricks-subscription", 1, undefined, scope))();
		(await offline.acquire("coralbricks-subscription", 1, undefined, scope))();
		expect(connect).toHaveBeenCalledTimes(1);
		(await offline.acquire("openai", 1))();
	});

	it("lets a waiter go ahead when the unit goes away, while the holder keeps running", async () => {
		const daemon = new LocalModuleDaemon(providerSlotsModule);
		const scope = { scope: "shared:coralbricks-subscription:a" };
		const holder = await processSlots(daemon).acquire("coralbricks-subscription", 1, undefined, scope);
		let waiterGranted = false;
		const waiter = processSlots(daemon).acquire("coralbricks-subscription", 1, undefined, scope);
		void waiter.then(() => {
			waiterGranted = true;
		});
		await delivered();
		expect(waiterGranted).toBe(false);

		await daemon.stop();
		await waiter;
		expect(waiterGranted).toBe(true);
		holder();
	});

	it("keeps provider lanes of different config roots independent in the one unit", async () => {
		const daemon = new LocalModuleDaemon(providerSlotsModule);
		const rootA = new DaemonProviderSlots({ connect: async () => daemon, key: () => "root-a" });
		const rootB = new DaemonProviderSlots({ connect: async () => daemon, key: () => "root-b" });
		const held = await rootA.acquire("openai", 1);
		let granted = false;
		const other = rootB.acquire("openai", 1);
		void other.then(() => {
			granted = true;
		});
		await delivered();
		expect(granted).toBe(true);
		(await other)();
		held();
	});

	it("goes ahead when the daemon tunnel cannot be opened, for scoped and ordinary lanes alike", async () => {
		const open = vi.fn(async () => {
			throw new Error("tunnel refused");
		});
		const olderDaemon = {
			welcome: {
				v: 1,
				daemon: { pid: 1, build: "older", startedAt: 0 },
				caps: { [PROVIDER_SLOTS_KIND]: 1 },
			},
			open,
			release: vi.fn(async () => {}),
			attach: vi.fn(async () => {
				throw new Error("tunnel refused");
			}),
			onReconnect: vi.fn(() => () => {}),
		} as unknown as ProviderSlotsDaemon;
		const client = new DaemonProviderSlots({ connect: async () => olderDaemon, key: () => "config-root" });

		(
			await client.acquire("coralbricks-subscription", 1, undefined, {
				scope: "shared:coralbricks-subscription:a",
			})
		)();
		(await client.acquire("openai", 1))();
		expect(open).toHaveBeenCalled();
	});

	it("installs the daemon broker only when none is configured", async () => {
		registerMockApi();
		const previousBroker = __providerInFlightForTesting.getBroker();
		configureProviderSlotBroker(undefined);
		try {
			const mock = createMockModel({
				provider: "coralbricks-subscription",
				handler: () => ({ content: ["reply"] }),
			});
			const context = { systemPrompt: [], messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };

			installDaemonProviderSlotBroker();
			expect(hasProviderSlotBroker()).toBe(true);
			// Under the test runner the daemon broker cannot attach, so the
			// plan-cap request dispatches under its local lane instead.
			const offlineResult = await streamSimple(mock.model, context, { apiKey: "cb-test" }).result();
			expect(offlineResult.content).toEqual([{ type: "text", text: "reply" }]);
			expect(mock.calls).toHaveLength(1);

			// A host-configured broker is retained, not replaced.
			const acquire = vi.fn(async () => () => {});
			configureProviderSlotBroker({ acquire });
			installDaemonProviderSlotBroker();
			await streamSimple(mock.model, context, { apiKey: "cb-test" }).result();
			expect(acquire).toHaveBeenCalledTimes(1);
			expect(mock.calls).toHaveLength(2);
		} finally {
			configureProviderSlotBroker(previousBroker);
			unregisterCustomApis("pi-ai/mock");
		}
	});

	it("grants a queued higher priority before an earlier lower one, FIFO within a level", async () => {
		const daemon = new LocalModuleDaemon(providerSlotsModule);
		const holder = await processSlots(daemon).acquire("openai", 1);
		const background = await take(daemon, 1, undefined, { priority: 0 });
		const highFirst = await take(daemon, 1, undefined, { priority: 1 });
		const highSecond = await take(daemon, 1, undefined, { priority: 1 });
		expect([background.granted, highFirst.granted, highSecond.granted]).toEqual([false, false, false]);

		holder();
		await delivered();
		expect(highFirst.granted).toBe(true);
		expect([background.granted, highSecond.granted]).toEqual([false, false]);
		(await highFirst.release)();
		await delivered();
		expect(highSecond.granted).toBe(true);
		expect(background.granted).toBe(false);
		(await highSecond.release)();
		await delivered();
		expect(background.granted).toBe(true);
		(await background.release)();
	});

	it("treats a legacy priority-less acquire as a main-session peer (priority 1)", async () => {
		const daemon = new LocalModuleDaemon(providerSlotsModule);
		const holder = await processSlots(daemon).acquire("openai", 1);
		// No options at all: what a pre-priority client puts on the wire.
		const legacyFirst = await take(daemon, 1);
		const background = await take(daemon, 1, undefined, { priority: 0 });
		const legacySecond = await take(daemon, 1);
		const urgent = await take(daemon, 1, undefined, { priority: 2 });

		holder();
		await delivered();
		expect(urgent.granted).toBe(true);
		(await urgent.release)();
		await delivered();
		expect(legacyFirst.granted).toBe(true);
		expect([background.granted, legacySecond.granted]).toEqual([false, false]);
		(await legacyFirst.release)();
		await delivered();
		expect(legacySecond.granted).toBe(true);
		(await legacySecond.release)();
		await delivered();
		expect(background.granted).toBe(true);
		(await background.release)();
	});

	it("an older daemon that ignores priority degrades to arrival FIFO without errors", async () => {
		const daemon = new LocalModuleDaemon(priorityBlindModule);
		const holder = await processSlots(daemon).acquire("openai", 1);
		const urgent = await take(daemon, 1, undefined, { priority: 5 });
		const background = await take(daemon, 1, undefined, { priority: 0 });
		const neutral = await take(daemon, 1, undefined, { priority: 1 });

		holder();
		await delivered();
		// The old unit never reads `priority`, so the wire order decides: FIFO.
		expect(urgent.granted).toBe(true);
		expect([background.granted, neutral.granted]).toEqual([false, false]);
		(await urgent.release)();
		await delivered();
		expect(background.granted).toBe(true);
		(await background.release)();
		await delivered();
		expect(neutral.granted).toBe(true);
		(await neutral.release)();
	});

	it("keeps strict priority however long a background waiter has waited (no aging)", async () => {
		const daemon = new LocalModuleDaemon(providerSlotsModule);
		const holder = await processSlots(daemon).acquire("openai", 1);
		const background = await take(daemon, 1, undefined, { priority: 0 });
		const realDateNow = Date.now;
		try {
			// Far past any threshold an aging boost could reintroduce: the clock a
			// queue would consult jumps a full day while the waiter sits in line.
			Date.now = () => realDateNow() + 24 * 60 * 60 * 1000;
			const foreground = await take(daemon, 1, undefined, { priority: 1 });
			holder();
			await delivered();
			expect(foreground.granted).toBe(true);
			expect(background.granted).toBe(false);
			(await foreground.release)();
			await delivered();
			expect(background.granted).toBe(true);
			(await background.release)();
		} finally {
			Date.now = realDateNow;
		}
	});
});

describe("DaemonProviderSlots reconnection", () => {
	it("drops the lost link, releases its lease, and adopts dispatched requests on the new one", async () => {
		const script = scriptedDaemon();
		const client = new DaemonProviderSlots({ connect: async () => script.daemon, key: () => "config-root" });
		const holderOptions: ProviderSlotAcquireOptions = {};
		const holder = client.acquire("openai", 1, undefined, holderOptions);
		await delivered();
		const first = script.tunnels[0]!;
		const acquire = JSON.parse(first.sent[0]!) as { t: string; id: number };
		expect(acquire.t).toBe("acquire");
		first.grant(acquire.id);
		const releaseHolder = await holder;
		// The request streams from here — mark it dispatched, as the dispatcher
		// does through the installed callback once its local slot is held.
		holderOptions.onDispatch?.();

		script.fireReconnect();
		await delivered();
		// The old lease went back and the old tunnel closed; the client re-attached.
		expect(script.releasedLeases).toEqual(["lease-1"]);
		expect(first.isOpen()).toBe(false);
		expect(script.tunnels).toHaveLength(2);
		const second = script.tunnels[1]!;
		// The dispatched request is adopted on the new link, never re-acquired.
		expect(JSON.parse(second.sent[0]!)).toEqual({
			t: "adopt",
			id: acquire.id,
			provider: "openai",
			lane: "config-root:openai",
		});

		releaseHolder();
		await delivered();
		// The release routes to the new link, and the emptied client lets it go.
		expect(second.sent[1]).toContain(`"t":"release"`);
		expect(second.isOpen()).toBe(false);
		expect(script.releasedLeases).toEqual(["lease-1", "lease-2"]);
	});

	it("a waiter pending on the lost link goes ahead, then needs fresh admission to dispatch against the replacement", async () => {
		const script = scriptedDaemon();
		const client = new DaemonProviderSlots({ connect: async () => script.daemon, key: () => "config-root" });
		const holderOptions: ProviderSlotAcquireOptions = {};
		const holder = client.acquire("openai", 1, undefined, holderOptions);
		await delivered();
		const first = script.tunnels[0]!;
		const grantedId = (JSON.parse(first.sent[0]!) as { id: number }).id;
		first.grant(grantedId);
		const releaseHolder = await holder;
		holderOptions.onDispatch?.();

		// The second request queues: the scripted daemon never grants it.
		const waitingOptions: ProviderSlotAcquireOptions = { priority: 0 };
		const waiting = client.acquire("openai", 1, undefined, waitingOptions);
		await delivered();
		expect(first.sent.filter(line => line.includes(`"t":"acquire"`))).toHaveLength(2);

		script.fireReconnect();
		// The waiter went ahead without a grant while the link was lost.
		const releaseWaiting = await waiting;
		await delivered();
		const second = script.tunnels[1]!;
		// The dispatched holder is adopted — and nothing else: the waiter's stale
		// admission is not re-queued on the wire at all.
		expect(second.sent.filter(line => line.includes(`"t":"adopt"`))).toHaveLength(1);
		expect(second.sent.some(line => line.includes(`"t":"acquire"`))).toBe(false);

		// The dispatch checkpoint rejects the stale admission: the waiter holds a
		// fail-open from the dead link, and a link exists again.
		expect(() => waitingOptions.onDispatch?.()).toThrow();
		// The dispatcher's retry takes a fresh admission, which queues on the new
		// link with the request's priority; once the unit grants it, the
		// checkpoint passes and the request is genuinely dispatched.
		const retryOptions: ProviderSlotAcquireOptions = { priority: 0 };
		const retry = client.acquire("openai", 1, undefined, retryOptions);
		await delivered();
		const retryLine = JSON.parse(
			second.sent.filter(line => line.includes(`"t":"acquire"`)).at(-1)!,
		) as { t: string; id: number; priority: number };
		expect(retryLine.priority).toBe(0);
		second.grant(retryLine.id);
		const releaseRetry = await retry;
		expect(() => retryOptions.onDispatch?.()).not.toThrow();

		releaseRetry();
		releaseWaiting();
		releaseHolder();
		await delivered();
		expect(second.sent.filter(line => line.includes(`"t":"release"`))).toHaveLength(3);
		expect(script.releasedLeases).toEqual(["lease-1", "lease-2"]);
	});

	it("rejects a capped backlog's stale admissions at dispatch, so a foreground waiter is granted first", async () => {
		const script = scriptedDaemon();
		const client = new DaemonProviderSlots({ connect: async () => script.daemon, key: () => "config-root" });
		// One dispatched request holds the capped lane; two background requests
		// queue behind it at the unit (limit 1, priority 0).
		const holderOptions: ProviderSlotAcquireOptions = {};
		const holder = client.acquire("openai", 1, undefined, holderOptions);
		await delivered();
		const first = script.tunnels[0]!;
		const holderId = (JSON.parse(first.sent[0]!) as { id: number }).id;
		first.grant(holderId);
		const releaseHolder = await holder;
		holderOptions.onDispatch?.();
		const backlogOptions: Array<ProviderSlotAcquireOptions> = [{ priority: 0 }, { priority: 0 }];
		const backlog = backlogOptions.map(options => client.acquire("openai", 1, undefined, options));
		await delivered();

		// The daemon is replaced: the lost link lets the queued backlog go ahead
		// (the fail-open fallback), and the client re-attaches to the new unit.
		script.fireReconnect();
		const releases = await Promise.all(backlog);
		await delivered();
		const second = script.tunnels[1]!;

		// Exactly the dispatched holder is adopted as running; the backlog is not
		// re-queued on the wire and is not adopted — its admissions are stale.
		const adopted = second.sent.filter(line => line.includes(`"t":"adopt"`));
		expect(adopted).toHaveLength(1);
		expect(JSON.parse(adopted[0]!)).toMatchObject({ id: holderId });
		for (const options of backlogOptions) expect(() => options.onDispatch?.()).toThrow();

		// Each background request's dispatch checkpoint rejects its stale
		// admission — the recovered daemon, not the fail-open, decides when it
		// may stream. The dispatcher then retries with fresh admissions, and a
		// foreground request queues behind the same recovered lane.
		const retryOptions: Array<ProviderSlotAcquireOptions> = [{ priority: 0 }, { priority: 0 }];
		const retries = retryOptions.map(options => client.acquire("openai", 1, undefined, options));
		await delivered();
		const foregroundOptions: ProviderSlotAcquireOptions = { priority: 1 };
		const foreground = client.acquire("openai", 1, undefined, foregroundOptions);
		await delivered();

		// The unit grants the foreground (priority 1) before the retried
		// background requests: its checkpoint passes at once, while a background
		// retry stays unadmitted and its checkpoint keeps rejecting.
		const foregroundLine = JSON.parse(
			second.sent.filter(line => line.includes(`"t":"acquire"`)).at(-1)!,
		) as { id: number; priority: number };
		expect(foregroundLine.priority).toBe(1);
		second.grant(foregroundLine.id);
		const releaseForeground = await foreground;
		expect(() => foregroundOptions.onDispatch?.()).not.toThrow();
		expect(() => retryOptions[0]!.onDispatch?.()).toThrow();

		// The foreground completes, the lane frees, and the retried background
		// requests are admitted in order — their checkpoints pass afterwards.
		releaseForeground();
		await delivered();
		const retryLines = second.sent
			.filter(line => line.includes(`"t":"acquire"`))
			.map(line => JSON.parse(line) as { id: number; priority: number })
			.filter(line => line.priority === 0);
		expect(retryLines).toHaveLength(2);
		second.grant(retryLines[0]!.id);
		const releaseRetry0 = await retries[0]!;
		expect(() => retryOptions[0]!.onDispatch?.()).not.toThrow();
		second.grant(retryLines[1]!.id);
		const releaseRetry1 = await retries[1]!;
		expect(() => retryOptions[1]!.onDispatch?.()).not.toThrow();

		for (const release of [releaseRetry1, releaseRetry0, ...releases, releaseHolder]) release();
		await delivered();
		expect(script.releasedLeases).toEqual(["lease-1", "lease-2"]);
	});
});

/** A pre-priority daemon unit: identical, but acquires arrive without `priority`, as from an older build. */
function priorityBlindUnit(unit: ModuleUnit): ModuleUnit {
	const stripPriority = (chunk: Uint8Array): Uint8Array => {
		const text = new TextDecoder().decode(chunk);
		try {
			const message = JSON.parse(text) as { t?: string; priority?: unknown };
			if (message.t === "acquire" && "priority" in message) {
				delete message.priority;
				return new TextEncoder().encode(`${JSON.stringify(message)}\n`);
			}
		} catch {
			// A frame split across chunks passes through; this harness sends one line per chunk.
		}
		return chunk;
	};
	return {
		label: unit.label,
		pids: () => unit.pids(),
		ready: unit.ready,
		exited: unit.exited,
		busy: () => unit.busy(),
		attach: (tunnel: ModuleTunnel, channel?: string) => {
			const blind: ModuleTunnel = {
				client: tunnel.client,
				send: data => tunnel.send(data),
				drained: () => tunnel.drained(),
				start: (onData, onClose) => tunnel.start(chunk => onData(stripPriority(chunk)), onClose),
				close: () => tunnel.close(),
			};
			return unit.attach(blind, channel);
		},
		stop: reason => unit.stop(reason),
	};
}

const priorityBlindModule: DaemonModule = {
	...providerSlotsModule,
	open: (context, request) => Promise.resolve(providerSlotsModule.open(context, request)).then(priorityBlindUnit),
};

/** A tunnel the test drives: records the lines the client writes, delivers grants on demand. */
interface ScriptedTunnel extends DaemonTunnel {
	/** Lines the client sent, one JSON message each (filled after a macrotask). */
	sent: string[];
	/** Deliver `{t:"granted",id}` to the client. */
	grant(id: number): void;
	/** Whether the tunnel is still open. */
	isOpen(): boolean;
}

/**
 * A scripted daemon connection for the client half's reconnect contract: the
 * test hands out tunnels (one per `open`), records released leases, and fires
 * reconnects itself. There is no unit behind the tunnels — the client's wire
 * behavior is what is under test.
 */
function scriptedDaemon(): {
	daemon: ProviderSlotsDaemon;
	tunnels: ScriptedTunnel[];
	releasedLeases: string[];
	fireReconnect(): void;
} {
	const tunnels: ScriptedTunnel[] = [];
	const releasedLeases: string[] = [];
	const reconnectSinks: Array<() => void> = [];
	const snapshot = { id: "scripted-unit" } as UnitSnapshot;
	const makeTunnel = (): ScriptedTunnel => {
		const encoder = new TextEncoder();
		const decoder = new TextDecoder();
		const sent: string[] = [];
		let toClient: ((chunk: Uint8Array) => void) | undefined;
		let onClose: ((reason: string | null) => void) | undefined;
		let open = true;
		const tunnel: ScriptedTunnel = {
			unit: snapshot,
			send: data => {
				// Record synchronously: a socket write completes before a later close,
				// so a line the client emits before dropping its link still counts.
				if (open) sent.push(typeof data === "string" ? data : decoder.decode(data));
				return true;
			},
			drained: () => Promise.resolve(),
			start: (onData, close) => {
				toClient = onData;
				onClose = close;
			},
			close: () => {
				if (!open) return;
				open = false;
				onClose?.(null);
			},
			ref() {},
			unref() {},
			grant: id => {
				queueMicrotask(() => {
					if (open) toClient?.(encoder.encode(`${JSON.stringify({ t: "granted", id })}\n`));
				});
			},
			isOpen: () => open,
			sent,
		};
		return tunnel;
	};
	const daemon = {
		welcome: {
			v: 1,
			daemon: { pid: 1, build: "test", startedAt: 0 },
			caps: { [PROVIDER_SLOTS_KIND]: 1 },
		},
		open: async () => {
			const lease = `lease-${tunnels.length + 1}`;
			const result = { unit: snapshot, lease, created: tunnels.length === 0 };
			tunnels.push(makeTunnel());
			return result;
		},
		release: async (lease: string) => {
			releasedLeases.push(lease);
		},
		attach: async () => tunnels[tunnels.length - 1]!,
		onReconnect: (sink: () => void) => {
			reconnectSinks.push(sink);
			return () => {};
		},
	} as unknown as ProviderSlotsDaemon;
	return { daemon, tunnels, releasedLeases, fireReconnect: () => void [...reconnectSinks].forEach(sink => sink()) };
}
