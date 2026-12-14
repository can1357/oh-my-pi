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
	streamSimple,
} from "@oh-my-pi/pi-ai/stream";
import {
	DaemonProviderSlots,
	installDaemonProviderSlotBroker,
	PROVIDER_SLOTS_KIND,
	type ProviderSlotsDaemon,
	providerSlotsModule,
} from "../../src/daemon/modules/provider-slots";
import { delivered, LocalModuleDaemon } from "../fixtures/local-module-daemon";

/** One simulated process's slots on `daemon`. */
function processSlots(daemon: LocalModuleDaemon): DaemonProviderSlots {
	return new DaemonProviderSlots({ connect: async () => daemon, key: () => "config-root" });
}

/** Ask for a slot from a new process and record when it was granted, once the request is delivered. */
async function take(
	daemon: LocalModuleDaemon,
	limit: number,
	signal?: AbortSignal,
	options?: { scope?: string },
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
		const running = await processSlots(daemon).acquire("openai", 1);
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
});
