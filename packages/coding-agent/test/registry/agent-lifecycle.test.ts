import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import {
	type AgentLifecycleApi,
	AgentLifecycleManager,
	type PersistedSubagentReviverFactory,
} from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
	type RegisterInput,
} from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TempDir } from "@oh-my-pi/pi-utils";

interface SessionStub {
	session: AgentSession;
	disposeCalls: () => number;
}

/** Minimal session: the lifecycle manager only ever calls dispose() on it. */
function makeSessionStub(dispose?: () => Promise<void>): SessionStub {
	let calls = 0;
	const stub = {
		dispose: async () => {
			calls++;
			await dispose?.();
		},
	};
	return { session: stub as unknown as AgentSession, disposeCalls: () => calls };
}

/** A session whose dispose signals `disposing` and then holds until `finish` resolves. */
function gatedSessionStub() {
	const disposing = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	const stub = makeSessionStub(() => {
		disposing.resolve();
		return finish.promise;
	});
	return { ...stub, disposing, finish };
}

/** Settle the async park chain (timer callback → park() → dispose → setStatus). */
async function flushAsync(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

/** Lets park() pass its cancel window and detach. */
async function passCancelWindow(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

const TTL = 20;

describe("AgentLifecycleManager", () => {
	let registry: AgentRegistryApi;
	let lifecycle: AgentLifecycleApi;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registry = AgentRegistry.global();
		lifecycle = AgentLifecycleManager.global();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/** Registers a subagent; defaults to a parked, session-less ref with a `/tmp` transcript. */
	function sub(id: string, fields: Partial<RegisterInput> = {}): AgentRef {
		return registry.register({
			id,
			displayName: "task",
			kind: "sub",
			session: null,
			sessionFile: `/tmp/${id}.jsonl`,
			status: "parked",
			...fields,
		});
	}

	function registerIdleSub(id: string, session: AgentSession | null, sessionFile: string | null = `/tmp/${id}.jsonl`) {
		return sub(id, { session, sessionFile, status: "idle" });
	}

	const coldFactory = (factory: PersistedSubagentReviverFactory, ttl = 0) =>
		lifecycle.setPersistedSubagentReviverFactory(factory, () => ttl);
	const tombstoneExists = (sessionFile: string) => Bun.file(`${sessionFile}.tombstone`).exists();

	it("registerIfAvailable never replaces a collision and reuses only the exact expected ref", () => {
		const parked = registerIdleSub("generation-Sub", null);
		registry.setStatus("generation-Sub", "parked", parked);
		const next: RegisterInput = {
			id: "generation-Sub",
			displayName: "replacement",
			kind: "sub",
			session: null,
			status: "running",
		};

		expect(registry.registerIfAvailable(next, null)).toBeUndefined();
		expect(registry.registerIfAvailable(next, parked)).toBe(parked);
		expect(registry.get("generation-Sub")).toBe(parked);

		registry.setStatus("generation-Sub", "aborted", parked);
		expect(registry.registerIfAvailable(next, parked)).toBeUndefined();
		expect(registry.attachSession("generation-Sub", makeSessionStub().session, undefined, parked)).toBe(false);
		expect(registry.setStatus("generation-Sub", "idle", parked)).toBe(false);
		expect(registry.get("generation-Sub")).toMatchObject({ status: "aborted", session: null });

		registry.unregister("generation-Sub", parked);
		expect(registry.registerIfAvailable(next, parked)).toBeUndefined();
		expect(registry.get("generation-Sub")).toBeUndefined();
	});

	it("global() rebinds to the current registry after a lone AgentRegistry reset so release still emits aborted (#11432)", async () => {
		const staleManager = lifecycle;
		AgentRegistry.resetGlobalForTests();
		const rebound = AgentLifecycleManager.global();
		expect(rebound).not.toBe(staleManager);

		const current = AgentRegistry.global();
		const ref = current.register({
			id: "Remote-Killed-Sub",
			displayName: "remote kill",
			kind: "sub",
			session: makeSessionStub().session,
			sessionFile: null,
			status: "running",
		});
		const killed = Promise.withResolvers<void>();
		const unsubscribe = current.onChange(event => {
			if (event.ref === ref && event.type === "status_changed" && event.ref.status === "aborted") killed.resolve();
		});
		try {
			await rebound.release("Remote-Killed-Sub", ref, { tombstone: true });
			await killed.promise;
			expect(current.get("Remote-Killed-Sub")).toMatchObject({ status: "aborted", session: null });
		} finally {
			unsubscribe();
		}
	});

	it("parks an idle adopted agent after its TTL; running disarms the timer and idle re-arms it", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("2-Sub", stub.session);
		lifecycle.adopt("2-Sub", { idleTtlMs: TTL });
		registry.setStatus("2-Sub", "running");

		vi.advanceTimersByTime(TTL * 10);
		await flushAsync();
		expect(registry.get("2-Sub")).toMatchObject({ status: "running", session: stub.session });
		expect(stub.disposeCalls()).toBe(0);

		registry.setStatus("2-Sub", "idle");
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		// Session disposed; ref and sessionFile retained.
		expect(registry.get("2-Sub")).toMatchObject({ status: "parked", session: null, sessionFile: "/tmp/2-Sub.jsonl" });
		expect(stub.disposeCalls()).toBe(1);
		expect(lifecycle.has("2-Sub")).toBe(true);
	});

	it("never parks Main or an agent adopted with idleTtlMs <= 0", async () => {
		vi.useFakeTimers();
		const main = makeSessionStub();
		const untimed = makeSessionStub();
		registry.register({
			id: MAIN_AGENT_ID,
			displayName: "main",
			kind: "main",
			session: main.session,
			status: "idle",
		});
		registerIdleSub("8-Sub", untimed.session);
		lifecycle.adopt(MAIN_AGENT_ID, { idleTtlMs: TTL });
		lifecycle.adopt("8-Sub", { idleTtlMs: 0 });

		expect(lifecycle.has(MAIN_AGENT_ID)).toBe(false);
		expect(lifecycle.has("8-Sub")).toBe(true);
		vi.advanceTimersByTime(60_000);
		await flushAsync();
		expect(registry.get(MAIN_AGENT_ID)).toMatchObject({ status: "idle", session: main.session });
		expect(registry.get("8-Sub")).toMatchObject({ status: "idle", session: untimed.session });
		expect(main.disposeCalls() + untimed.disposeCalls()).toBe(0);
	});

	describe("idle-agent cap", () => {
		/** Registers an idle sub with a live stub session and adopts it under `maxIdleAgents`. */
		function adoptIdle(id: string, maxIdleAgents: number, session = makeSessionStub().session) {
			registerIdleSub(id, session);
			lifecycle.adopt(id, { idleTtlMs: 0, maxIdleAgents, revive: async () => makeSessionStub().session });
			return session;
		}
		const isLive = (id: string) => registry.get(id)?.status === "idle" && registry.get(id)?.session != null;

		it("parks the longest-idle agents beyond the cap and keeps them revivable", async () => {
			adoptIdle("Cap-A", 2);
			adoptIdle("Cap-B", 2);
			adoptIdle("Cap-C", 2);
			await flushAsync();
			expect(registry.get("Cap-A")).toMatchObject({ status: "parked", session: null });
			expect(["Cap-B", "Cap-C"].every(isLive)).toBe(true);

			// B finishes another turn, so C is now the longest idle.
			registry.setStatus("Cap-B", "running");
			registry.setStatus("Cap-B", "idle");
			adoptIdle("Cap-D", 2);
			await flushAsync();
			expect(registry.get("Cap-C")?.status).toBe("parked");
			expect(["Cap-B", "Cap-D"].every(isLive)).toBe(true);

			// Reviving A makes it the newest idle agent; B is parked in its place.
			await lifecycle.ensureLive("Cap-A");
			await flushAsync();
			expect(registry.get("Cap-B")?.status).toBe("parked");
			expect(["Cap-A", "Cap-D"].every(isLive)).toBe(true);
		});

		it("neither counts nor parks running agents or sessions owing IRC turns", async () => {
			const busy = adoptIdle("Cap-Busy", 1);
			registry.setStatus("Cap-Busy", "running");
			adoptIdle("Cap-Old", 1);
			const owed = makeSessionStub().session;
			Object.assign(owed, { ircWakesPending: true });
			adoptIdle("Cap-Owed", 1, owed);
			await flushAsync();
			expect(registry.get("Cap-Busy")).toMatchObject({ status: "running", session: busy });
			expect(["Cap-Old", "Cap-Owed"].every(isLive)).toBe(true);

			registry.setStatus("Cap-Busy", "idle");
			await flushAsync();
			expect(registry.get("Cap-Old")?.status).toBe("parked");
			expect(["Cap-Busy", "Cap-Owed"].every(isLive)).toBe(true);
		});

		it("a cap <= 0 never parks", async () => {
			for (const id of ["Uncapped-A", "Uncapped-B", "Uncapped-C"]) adoptIdle(id, 0);
			await flushAsync();
			expect(["Uncapped-A", "Uncapped-B", "Uncapped-C"].every(isLive)).toBe(true);
		});
	});

	it("ensureLive revives a parked agent once through its reviver, coalescing concurrent calls, and flips it to idle", async () => {
		const gate = Promise.withResolvers<void>();
		const revived = makeSessionStub();
		const revive = vi.fn(async () => {
			await gate.promise;
			return revived.session;
		});
		sub("3-Sub");
		lifecycle.adopt("3-Sub", { idleTtlMs: 0, revive });

		const both = Promise.all([lifecycle.ensureLive("3-Sub"), lifecycle.ensureLive("3-Sub")]);
		gate.resolve();

		expect(await both).toEqual([revived.session, revived.session]);
		expect(revive).toHaveBeenCalledTimes(1);
		expect(registry.get("3-Sub")).toMatchObject({
			status: "idle",
			session: revived.session,
			sessionFile: "/tmp/3-Sub.jsonl",
		});
	});

	it("reclaimDeadCorpse frees a parked, session-less, unadopted id and refuses live/adopted refs (#8490)", async () => {
		// Registered running, then parked with no session and no adoption: unrevivable, it would poison its id.
		const corpse = sub("Corpse-Sub", { status: "running" });
		registry.setStatus("Corpse-Sub", "parked", corpse);
		await expect(lifecycle.ensureLive("Corpse-Sub")).rejects.toThrow(/parked and cannot be revived/);

		const live = makeSessionStub();
		const liveRef = sub("Live-Sub", { session: live.session, status: "running" });
		expect(await lifecycle.reclaimDeadCorpse("Live-Sub", liveRef)).toBe(false);
		expect(registry.get("Live-Sub")?.session).toBe(live.session);

		const adopted = sub("Adopted-Sub");
		lifecycle.adopt("Adopted-Sub", { idleTtlMs: 0, revive: async () => makeSessionStub().session }, adopted);
		expect(await lifecycle.reclaimDeadCorpse("Adopted-Sub", adopted)).toBe(false);
		expect(registry.get("Adopted-Sub")).toBe(adopted);
		// A stale expected ref is never reclaimed.
		expect(await lifecycle.reclaimDeadCorpse("Corpse-Sub", adopted)).toBe(false);

		coldFactory(async () => ({ refused: "it ran isolated" }), TTL);
		expect(await lifecycle.reclaimDeadCorpse("Corpse-Sub", corpse)).toBe(true);
		expect(registry.get("Corpse-Sub")).toBeUndefined();
		const respawn = registry.registerIfAvailable(
			{ id: "Corpse-Sub", displayName: "task", kind: "sub", session: null, status: "running" },
			null,
		);
		expect(respawn?.status).toBe("running");
		expect(registry.get("Corpse-Sub")).toBe(respawn);
	});

	it("reclaimDeadCorpse preserves an unadopted parked ref when its persisted session can cold-revive", async () => {
		const revived = makeSessionStub();
		const cold = sub("Cold-Sub");
		const factory = vi.fn(async (ref: AgentRef) => {
			expect(ref).toBe(cold);
			return async () => revived.session;
		});
		coldFactory(factory);

		expect(await lifecycle.reclaimDeadCorpse("Cold-Sub", cold)).toBe(false);
		expect(registry.get("Cold-Sub")).toBe(cold);
		expect(factory).toHaveBeenCalledTimes(1);
		expect(await lifecycle.ensureLive("Cold-Sub")).toBe(revived.session);
		expect(registry.get("Cold-Sub")?.session).toBe(revived.session);
	});

	it("tombstoning a parked agent during revive prevents the stale session from attaching", async () => {
		const gate = Promise.withResolvers<void>();
		const revived = makeSessionStub();
		const ref = sub("Revive-Killed");
		const revive = async () => {
			await gate.promise;
			return revived.session;
		};
		lifecycle.adopt("Revive-Killed", { idleTtlMs: 0, revive }, ref);

		const revival = lifecycle.ensureLive("Revive-Killed");
		expect(await lifecycle.release("Revive-Killed", ref, { tombstone: true })).toBe(true);
		expect(registry.get("Revive-Killed")).toMatchObject({ status: "aborted", session: null });

		gate.resolve();
		await expect(revival).rejects.toThrow(/became terminal/);
		expect(revived.disposeCalls()).toBe(1);
		expect(registry.get("Revive-Killed")).toMatchObject({ status: "aborted", session: null });
	});

	it("explains why ensureLive cannot revive: unknown id, no reviver, or a declining factory", async () => {
		await expect(lifecycle.ensureLive("9-Ghost")).rejects.toThrow(/history:\/\/9-Ghost/);

		sub("5-Sub", { sessionFile: undefined });
		lifecycle.adopt("5-Sub", { idleTtlMs: 0 });
		await expect(lifecycle.ensureLive("5-Sub")).rejects.toThrow(/cannot be revived.*no reviver registered/);

		sub("7-Sub");
		coldFactory(async () => undefined, TTL);
		await expect(lifecycle.ensureLive("7-Sub")).rejects.toThrow(/cannot be revived.*no reviver registered/);
	});

	it("ensureLive cold-revives a never-adopted parked ref, retrying a failed revive, and rejoins the lifecycle", async () => {
		vi.useFakeTimers();
		const revived = makeSessionStub();
		sub("6-Sub");
		let factoryCalls = 0;
		coldFactory(async () => {
			const failFirst = ++factoryCalls === 1;
			return async () => {
				if (failFirst) throw new Error("stale context");
				return revived.session;
			};
		}, TTL);

		await expect(lifecycle.ensureLive("6-Sub")).rejects.toThrow(/stale context/);
		expect(registry.get("6-Sub")?.status).toBe("parked");
		expect(await lifecycle.ensureLive("6-Sub")).toBe(revived.session);
		expect(factoryCalls).toBe(2);
		expect(registry.get("6-Sub")).toMatchObject({ status: "idle", session: revived.session });

		// Adopted on demand with the configured TTL: it re-parks like any idle subagent.
		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("6-Sub")?.status).toBe("parked");
		expect(revived.disposeCalls()).toBe(1);
	});

	it("keeps the replacement agent parkable when a stale cold-revive factory finishes", async () => {
		const id = "ReplacedDuringColdRevive";
		sub(id, { sessionFile: "/old.jsonl" });
		const ready = Promise.withResolvers<void>();
		coldFactory(async () => {
			await ready.promise;
			return async () => makeSessionStub().session;
		});

		const stale = lifecycle.ensureLive(id);
		const live = makeSessionStub();
		const replacement = registerIdleSub(id, live.session);
		lifecycle.adopt(id, { idleTtlMs: 0 }, replacement);
		ready.resolve();

		await expect(stale).rejects.toThrow(/changed while its persisted session was being prepared/);
		await lifecycle.park(id);
		expect(replacement.status).toBe("parked");
		expect(live.disposeCalls()).toBe(1);
	});

	it("a permanently refused revive names the cause and is not retried on later wakes", async () => {
		const ref = sub("7b-Sub");
		const factory = vi.fn(async () => ({ refused: "it ran isolated" }));
		coldFactory(factory, TTL);

		await expect(lifecycle.ensureLive("7b-Sub")).rejects.toThrow(
			'Agent "7b-Sub" is parked and cannot be resumed: it ran isolated. Its transcript remains readable at history://7b-Sub.',
		);
		await expect(lifecycle.ensureLive("7b-Sub")).rejects.toThrow(/cannot be resumed: it ran isolated/);
		expect(await lifecycle.reclaimDeadCorpse(ref.id, ref)).toBe(true);
		expect(factory).toHaveBeenCalledTimes(1);
	});

	it("release disposes a live adopted agent, unregisters it, and leaves no pending park", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("6-Sub", stub.session);
		lifecycle.adopt("6-Sub", { idleTtlMs: TTL });

		await lifecycle.release("6-Sub");
		expect(registry.get("6-Sub")).toBeUndefined();
		expect(lifecycle.has("6-Sub")).toBe(false);

		// The disarmed timer must not fire a late park (which would double-dispose).
		vi.advanceTimersByTime(TTL * 10);
		await flushAsync();
		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("6-Sub")).toBeUndefined();
	});

	it("keeps owned resources through parking and releases them with the agent", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		const onRelease = vi.fn(async () => {});
		registerIdleSub("Owned-Sub", stub.session);
		lifecycle.adopt("Owned-Sub", { idleTtlMs: TTL, onRelease });

		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Owned-Sub")?.status).toBe("parked");
		expect(stub.disposeCalls()).toBe(1);
		expect(onRelease).not.toHaveBeenCalled();

		await lifecycle.release("Owned-Sub");
		expect(onRelease).toHaveBeenCalledTimes(1);
	});

	it("stays the global manager until the dispose with the latest deadline ends", async () => {
		const stub = gatedSessionStub();
		const ref = registerIdleSub("Held-Global-Sub", stub.session);
		lifecycle.adopt("Held-Global-Sub", { idleTtlMs: 0, onRelease: async () => {} }, ref);

		const early = lifecycle.dispose(Date.now());
		const later = lifecycle.dispose(Date.now() + 30_000);
		await early;
		// The held adoption is still asked through `global()` while the later dispose drains.
		expect(AgentLifecycleManager.global()).toBe(lifecycle);
		expect(AgentLifecycleManager.global().has("Held-Global-Sub")).toBe(true);

		stub.finish.resolve();
		await later;
		expect(AgentLifecycleManager.global()).not.toBe(lifecycle);
	});

	// An isolation run that finishes while a dispose releases its agent asks `has()` whether the workspace cleanup is
	// the release hook's; answering false before the hook ran let the run delete the workspace the hook captures.
	it("keeps an agent a dispose releases adopted until its hook settles, without a second dispose or hook", async () => {
		const stub = gatedSessionStub();
		const ref = registerIdleSub("Swept-Sub", stub.session);
		const hookStarted = Promise.withResolvers<void>();
		const hookGate = Promise.withResolvers<void>();
		let adoptedAtHook: boolean | undefined;
		const onRelease = vi.fn(async () => {
			adoptedAtHook = lifecycle.has("Swept-Sub");
			hookStarted.resolve();
			await hookGate.promise;
		});
		lifecycle.adopt("Swept-Sub", { idleTtlMs: 0, onRelease }, ref);

		const disposing = lifecycle.dispose(Date.now() + 30_000);
		await stub.disposing.promise;
		expect(lifecycle.has("Swept-Sub")).toBe(true);
		// A second dispose leaves the release to the first.
		const again = lifecycle.dispose(Date.now() + 30_000);
		stub.finish.resolve();
		await hookStarted.promise;
		expect(lifecycle.has("Swept-Sub")).toBe(true);
		hookGate.resolve();
		await Promise.all([disposing, again]);

		expect(adoptedAtHook).toBe(true);
		expect(onRelease).toHaveBeenCalledTimes(1);
		expect(stub.disposeCalls()).toBe(1);
		expect(lifecycle.has("Swept-Sub")).toBe(false);
	});

	it("a cold revive that fails while its agent is killed does not put the adoption back", async () => {
		const manager = new AgentLifecycleManager(registry);
		const warm = makeSessionStub();
		const hookGate = Promise.withResolvers<void>();
		const onRelease = vi.fn(() => hookGate.promise);
		const warmReviver = async () => warm.session;
		const ref = registerIdleSub("Cold-Sub", warm.session);
		manager.adopt("Cold-Sub", { idleTtlMs: 0, revive: warmReviver, onRelease }, ref);
		registry.detachSession("Cold-Sub", ref);
		registry.setStatus("Cold-Sub", "parked", ref);
		manager.forgetReviver("Cold-Sub", warmReviver);
		const reviving = Promise.withResolvers<void>();
		const fail = Promise.withResolvers<void>();
		manager.setPersistedSubagentReviverFactory(
			async () => async () => {
				reviving.resolve();
				await fail.promise;
				throw new Error("revive failed");
			},
			() => 0,
		);

		const live = manager.ensureLive("Cold-Sub").catch((error: unknown) => error);
		await reviving.promise;
		// A kill keeps the ref registered, so no `removed` event drops an adoption put back by mistake.
		const released = manager.release("Cold-Sub", undefined, { tombstone: true });
		fail.resolve();
		expect(await live).toBeInstanceOf(Error);
		hookGate.resolve();
		await released;
		expect(onRelease).toHaveBeenCalledTimes(1);
		expect(manager.has("Cold-Sub")).toBe(false);
	});

	it("keeps an agent adopted after dispose began until the release its adopt starts has run the hook", async () => {
		const stub = gatedSessionStub();
		const hookStarted = Promise.withResolvers<void>();
		const hookGate = Promise.withResolvers<void>();
		await lifecycle.dispose(Date.now() + 30_000);
		const ref = registerIdleSub("Late-Iso-Sub", stub.session);
		lifecycle.adopt(
			"Late-Iso-Sub",
			{
				idleTtlMs: 0,
				onRelease: () => {
					hookStarted.resolve();
					return hookGate.promise;
				},
			},
			ref,
		);

		await stub.disposing.promise;
		expect(lifecycle.has("Late-Iso-Sub")).toBe(true);
		stub.finish.resolve();
		await hookStarted.promise;
		expect(lifecycle.has("Late-Iso-Sub")).toBe(true);
		hookGate.resolve();
		// A dispose waits for the releases earlier disposes and adopts started.
		await lifecycle.dispose(Date.now() + 30_000);
		expect(lifecycle.has("Late-Iso-Sub")).toBe(false);
	});

	it("keeps the release hook when a dead thread's warm reviver is dropped, through cold revival", async () => {
		const manager = new AgentLifecycleManager(registry);
		const warm = makeSessionStub();
		const revived = makeSessionStub();
		const onRelease = vi.fn(async () => {});
		const warmReviver = async () => warm.session;
		const ref = registerIdleSub("Iso-Sub", warm.session);
		manager.adopt("Iso-Sub", { idleTtlMs: 0, revive: warmReviver, onRelease }, ref);
		// The session's worker died: the bridge parks the ref, then drops the reviver that lived there.
		registry.detachSession("Iso-Sub", ref);
		registry.setStatus("Iso-Sub", "parked", ref);
		expect(manager.forgetReviver("Iso-Sub", warmReviver)).toBe(true);
		manager.setPersistedSubagentReviverFactory(
			async () => async () => revived.session,
			() => 0,
		);

		expect(await manager.ensureLive("Iso-Sub")).toBe(revived.session);
		await manager.release("Iso-Sub");
		expect(revived.disposeCalls()).toBe(1);
		expect(onRelease).toHaveBeenCalledTimes(1);
	});

	it("releases an agent adopted during concurrent disposes, and the dispose with the later deadline waits for it", async () => {
		const heldGate = Promise.withResolvers<void>();
		const lateGate = Promise.withResolvers<void>();
		const lateHookStarted = Promise.withResolvers<void>();
		registerIdleSub("held-Sub", null);
		lifecycle.adopt("held-Sub", { idleTtlMs: 0, onRelease: () => heldGate.promise });

		// The first dispose gives up at once; the second one waits for everything the manager still releases.
		const early = lifecycle.dispose(Date.now());
		let laterSettled = false;
		const later = lifecycle.dispose(Date.now() + 30_000).then(() => {
			laterSettled = true;
		});
		await early;

		registerIdleSub("late-Sub", null);
		lifecycle.adopt("late-Sub", {
			idleTtlMs: 0,
			onRelease: () => {
				lateHookStarted.resolve();
				return lateGate.promise;
			},
		});
		await lateHookStarted.promise;
		heldGate.resolve();
		// A macrotask turn runs every pending microtask first: a drain that stopped after the pass over the releases it
		// saw at dispose time would have settled `later` by now, with the late hook still gated.
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		expect(laterSettled).toBe(false);

		lateGate.resolve();
		await later;
		expect(laterSettled).toBe(true);
		expect(registry.get("late-Sub")).toBeUndefined();
	});

	it("does not let one stuck adopted agent block sibling disposal", async () => {
		const stuck = gatedSessionStub();
		const sibling = makeSessionStub();
		registerIdleSub("stuck-Sub", stuck.session);
		registerIdleSub("sibling-Sub", sibling.session);
		lifecycle.adopt("stuck-Sub", { idleTtlMs: TTL });
		lifecycle.adopt("sibling-Sub", { idleTtlMs: TTL });

		await lifecycle.dispose(Date.now());

		expect(stuck.disposeCalls()).toBe(1);
		expect(sibling.disposeCalls()).toBe(1);
		stuck.finish.resolve();
		await flushAsync();
	});

	it("a delayed release cannot remove or mutate a replacement ref with the same id", async () => {
		const old = gatedSessionStub();
		const oldRef = registerIdleSub("cas-Sub", old.session);
		lifecycle.adopt("cas-Sub", { idleTtlMs: 0 }, oldRef);
		const releasing = lifecycle.release("cas-Sub", oldRef);
		await old.disposing.promise;

		const replacementSession = makeSessionStub();
		const replacement = registerIdleSub("cas-Sub", replacementSession.session, "/tmp/replacement.jsonl");
		lifecycle.adopt("cas-Sub", { idleTtlMs: 0 }, replacement);
		expect(registry.setStatus("cas-Sub", "aborted", oldRef)).toBe(false);
		expect(registry.detachSession("cas-Sub", oldRef)).toBe(false);
		expect(registry.unregister("cas-Sub", oldRef)).toBe(false);

		old.finish.resolve();
		await releasing;

		expect(registry.get("cas-Sub")).toBe(replacement);
		expect(replacement).toMatchObject({ status: "idle", session: replacementSession.session });
		expect(replacementSession.disposeCalls()).toBe(0);
		expect(lifecycle.has("cas-Sub", replacement)).toBe(true);
	});

	it("isParking is true while park is in flight; session is detached before dispose", async () => {
		const stub = gatedSessionStub();
		registerIdleSub("7-Sub", stub.session);
		lifecycle.adopt("7-Sub", { idleTtlMs: 0 });

		// park() registers the in-flight entry synchronously, then yields a cancel window before detach.
		const parking = lifecycle.park("7-Sub");
		expect(lifecycle.isParking("7-Sub")).toBe(true);
		expect(registry.get("7-Sub")).toMatchObject({ status: "idle", session: stub.session });

		await passCancelWindow();
		expect(stub.disposeCalls()).toBe(1);
		expect(lifecycle.isParking("7-Sub")).toBe(true);
		// Callers never see a dying session attached to an idle ref.
		expect(registry.get("7-Sub")).toMatchObject({ status: "parked", session: null });

		stub.finish.resolve();
		await parking;
		expect(lifecycle.isParking("7-Sub")).toBe(false);
		expect(registry.get("7-Sub")).toMatchObject({ status: "parked", session: null });
	});

	it("does not revive the next owner of an id while the previous owner's park is disposing", async () => {
		const id = "ReplacedWhileParking";
		const original = gatedSessionStub();
		const ref = registerIdleSub(id, original.session);
		lifecycle.adopt(id, { idleTtlMs: 0 }, ref);
		const parking = lifecycle.park(id);
		await original.disposing.promise;
		const live = lifecycle.ensureLive(id);
		const replacement = sub(id, { sessionFile: `/new/${id}.jsonl` });
		const revive = vi.fn(async () => makeSessionStub().session);
		coldFactory(async () => revive);
		original.finish.resolve();
		await parking;

		await expect(live).rejects.toThrow(/changed while waiting/);
		expect(replacement.session).toBeNull();
		expect(revive).not.toHaveBeenCalled();
	});

	it("does not revive the next owner of an id that took over while a killed agent was reopening", async () => {
		using tempDir = TempDir.createSync("omp-lifecycle-reopen-replaced-");
		const id = "ReplacedWhileReopening";
		const sessionFile = path.join(tempDir.path(), `${id}.jsonl`);
		await Bun.write(sessionFile, "");
		const killed = sub(id, { session: makeSessionStub().session, sessionFile, status: "running" });
		expect(await lifecycle.release(id, killed, { tombstone: true })).toBe(true);
		const revive = vi.fn(async () => makeSessionStub().session);
		coldFactory(async () => revive);

		// Swap in a new owner while the reopen awaits the tombstone removal.
		let replacement: AgentRef | undefined;
		vi.spyOn(fsp, "rm").mockImplementation((async (target: string) => {
			if (!target.endsWith(".tombstone")) return;
			const reopened = registry.get(id);
			if (reopened) registry.unregister(id, reopened);
			replacement = sub(id, { sessionFile: `/new/${id}.jsonl` });
		}) as typeof fsp.rm);

		await expect(lifecycle.ensureLive(id)).rejects.toThrow(/changed while reopening/);
		expect(replacement?.session).toBeNull();
		expect(revive).not.toHaveBeenCalled();
	});

	it("ensureLive during pre-detach park cancels park and keeps the live session", async () => {
		const stub = gatedSessionStub();
		registerIdleSub("Race-Keep", stub.session);
		lifecycle.adopt("Race-Keep", { idleTtlMs: 0 });

		const parking = lifecycle.park("Race-Keep");
		// Same tick as park start: cancel window is still open.
		const session = await lifecycle.ensureLive("Race-Keep");
		await parking;

		expect(session).toBe(stub.session);
		expect(stub.disposeCalls()).toBe(0);
		expect(lifecycle.isParking("Race-Keep")).toBe(false);
		expect(registry.get("Race-Keep")).toMatchObject({ status: "idle", session: stub.session });
	});

	it("a same-turn kill rejects the caller that cancelled the park, but a later call can revive", async () => {
		using tempDir = TempDir.createSync("omp-lifecycle-kill-cancelled-park-");
		const id = "KillCancelledPark";
		const original = gatedSessionStub();
		const ref = registerIdleSub(id, original.session, path.join(tempDir.path(), `${id}.jsonl`));
		lifecycle.adopt(id, { idleTtlMs: 0 }, ref);
		const revived = makeSessionStub();
		const factory = vi.fn(async () => async () => revived.session);
		coldFactory(factory);

		const parking = lifecycle.park(id);
		const live = lifecycle.ensureLive(id);
		const killing = lifecycle.release(id, ref, { tombstone: true });
		try {
			await expect(live).rejects.toThrow(/changed while waiting/);
			await original.disposing.promise;
			// The park has finished and the ref is aborted, but release still owns disposal.
			await expect(lifecycle.ensureLive(id)).rejects.toThrow(/still shutting down/);
			expect(factory).not.toHaveBeenCalled();
		} finally {
			original.finish.resolve();
			await Promise.all([parking, killing]);
		}
		expect(original.disposeCalls()).toBe(1);
		expect(registry.get(id)).toBe(ref);
		expect(ref).toMatchObject({ status: "aborted", session: null });
		expect(await lifecycle.ensureLive(id)).toBe(revived.session);
		expect(registry.get(id)).not.toBe(ref);
	});

	it("rejects park waiters and new callers while a plain release disposes the session", async () => {
		const id = "RemoveWhileParking";
		const original = gatedSessionStub();
		const ref = registerIdleSub(id, original.session);
		lifecycle.adopt(id, { idleTtlMs: 0 }, ref);

		const parking = lifecycle.park(id);
		const waiter = lifecycle.ensureLive(id);
		const removing = lifecycle.release(id, ref);
		try {
			await expect(waiter).rejects.toThrow(/changed while waiting/);
			await original.disposing.promise;
			await expect(lifecycle.ensureLive(id)).rejects.toThrow(/being removed and cannot be revived/);
		} finally {
			original.finish.resolve();
			await Promise.all([parking, removing]);
		}
		expect(original.disposeCalls()).toBe(1);
		expect(registry.get(id)).toBeUndefined();
	});

	it("a kill waiting for a detached park does not fence a replacement with the same id", async () => {
		const id = "KillReplacedPark";
		const original = gatedSessionStub();
		const ref = registerIdleSub(id, original.session, null);
		lifecycle.adopt(id, { idleTtlMs: 0 }, ref);
		const parking = lifecycle.park(id);
		await original.disposing.promise;
		const stale = lifecycle.ensureLive(id);
		const killing = lifecycle.release(id, ref, { tombstone: true });
		const replacementSession = makeSessionStub().session;
		const replacement = registerIdleSub(id, replacementSession);
		const fresh = lifecycle.ensureLive(id);
		original.finish.resolve();

		await Promise.all([expect(stale).rejects.toThrow(/changed while waiting/), parking, killing]);
		expect(await fresh).toBe(replacementSession);
		expect(registry.get(id)).toBe(replacement);
		expect(replacement.status).toBe("idle");
	});

	it("ensureLive after park detaches waits for dispose then revives once", async () => {
		const stub = gatedSessionStub();
		const revived = makeSessionStub();
		const revive = vi.fn(async () => revived.session);
		registerIdleSub("Race-Revive", stub.session);
		lifecycle.adopt("Race-Revive", { idleTtlMs: 0, revive });

		const parking = lifecycle.park("Race-Revive");
		await passCancelWindow();
		expect(registry.get("Race-Revive")).toMatchObject({ status: "parked", session: null });
		expect(stub.disposeCalls()).toBe(1);

		const first = lifecycle.ensureLive("Race-Revive");
		const second = lifecycle.ensureLive("Race-Revive");
		// Blocked on park until dispose finishes: never hands out the dying session.
		let firstSettled = false;
		void first.then(() => {
			firstSettled = true;
		});
		await flushAsync();
		expect(firstSettled).toBe(false);
		expect(revive).not.toHaveBeenCalled();

		stub.finish.resolve();
		const [a, b] = await Promise.all([first, second, parking]);
		expect(revive).toHaveBeenCalledTimes(1);
		expect([a, b]).toEqual([revived.session, revived.session]);
		expect(registry.get("Race-Revive")).toMatchObject({ status: "idle", session: revived.session });
		expect(stub.disposeCalls()).toBe(1);
	});

	it("concurrent park calls coalesce into one dispose", async () => {
		const stub = makeSessionStub();
		registerIdleSub("Race-ParkOnce", stub.session);
		lifecycle.adopt("Race-ParkOnce", { idleTtlMs: 0 });

		await Promise.all([lifecycle.park("Race-ParkOnce"), lifecycle.park("Race-ParkOnce")]);

		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("Race-ParkOnce")).toMatchObject({ status: "parked", session: null });
	});

	it("dispose failure still leaves the agent parked, detached, and revivable", async () => {
		const stub = makeSessionStub(async () => {
			throw new Error("dispose blew up");
		});
		const revived = makeSessionStub();
		registerIdleSub("Park-FailDispose", stub.session);
		lifecycle.adopt("Park-FailDispose", { idleTtlMs: 0, revive: async () => revived.session });

		await lifecycle.park("Park-FailDispose");

		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("Park-FailDispose")).toMatchObject({ status: "parked", session: null });
		expect(lifecycle.isParking("Park-FailDispose")).toBe(false);
		expect(await lifecycle.ensureLive("Park-FailDispose")).toBe(revived.session);
		expect(registry.get("Park-FailDispose")?.status).toBe("idle");
	});

	it("revive failure leaves the agent parked without a live session", async () => {
		const stub = gatedSessionStub();
		registerIdleSub("Park-FailRevive", stub.session);
		const revive = async (): Promise<AgentSession> => {
			throw new Error("revive blew up");
		};
		lifecycle.adopt("Park-FailRevive", { idleTtlMs: 0, revive });

		const parking = lifecycle.park("Park-FailRevive");
		await passCancelWindow();
		const ensure = lifecycle.ensureLive("Park-FailRevive");
		stub.finish.resolve();
		await parking;

		await expect(ensure).rejects.toThrow(/revive blew up/);
		expect(registry.get("Park-FailRevive")).toMatchObject({ status: "parked", session: null });
		expect(lifecycle.has("Park-FailRevive")).toBe(true);
	});

	it("cancelled park re-arms the idle TTL so a later park still fires", async () => {
		vi.useFakeTimers();
		const stub = makeSessionStub();
		registerIdleSub("Park-Rearm", stub.session);
		lifecycle.adopt("Park-Rearm", { idleTtlMs: TTL });

		const parking = lifecycle.park("Park-Rearm");
		expect(await lifecycle.ensureLive("Park-Rearm")).toBe(stub.session);
		await parking;
		expect(stub.disposeCalls()).toBe(0);
		expect(registry.get("Park-Rearm")?.status).toBe("idle");

		vi.advanceTimersByTime(TTL);
		await flushAsync();
		expect(registry.get("Park-Rearm")?.status).toBe("parked");
		expect(stub.disposeCalls()).toBe(1);
	});

	it("tombstone release keeps a killed ref as terminal `aborted` so a persisted-subagent rescan cannot resurrect it", async () => {
		using tempDir = TempDir.createSync("omp-lifecycle-tombstone-");
		const rootSessionFile = path.join(tempDir.path(), "main.jsonl");
		const workerId = "Killed-Sub";
		const workerSessionFile = path.join(tempDir.path(), "main", `${workerId}.jsonl`);
		await Bun.write(rootSessionFile, "");
		await Bun.write(workerSessionFile, "");

		// Mirrors the real wrapped dispose (`unregisterUnlessParked`): disposing a live session unregisters the
		// ref unless it is already terminal, so the ref must be marked `aborted` before dispose runs.
		const stub = makeSessionStub(async () => {
			const live = registry.get(workerId);
			if (live && live.status !== "parked" && live.status !== "aborted") registry.unregister(workerId, live);
		});
		const ref = sub(workerId, { session: stub.session, sessionFile: workerSessionFile, status: "running" });

		// The aborted status is published only once the session is detached.
		const published: Array<{ status: string; session: unknown }> = [];
		registry.onChange(event => {
			if (event.type === "status_changed" && event.ref.id === workerId) {
				published.push({ status: event.ref.status, session: event.ref.session });
			}
		});
		expect(await lifecycle.release(workerId, ref, { tombstone: true })).toBe(true);
		expect(published).toEqual([{ status: "aborted", session: null }]);
		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get(workerId)).toMatchObject({ status: "aborted", session: null });
		await expect(lifecycle.ensureLive(workerId)).rejects.toThrow(/was killed/);

		// The sidecar preserves the terminal decision across a fresh registry.
		expect(await tombstoneExists(workerSessionFile)).toBe(true);
		const restoredRegistry = new AgentRegistry();
		await registerPersistedSubagents(restoredRegistry, rootSessionFile);
		expect(restoredRegistry.get(workerId)?.status).toBe("aborted");
	});

	it("ensureLive revives a killed agent from its transcript as a fresh generation", async () => {
		using tempDir = TempDir.createSync("omp-lifecycle-reopen-");
		const rootSessionFile = path.join(tempDir.path(), "main.jsonl");
		const workerId = "Reopen-Sub";
		const workerSessionFile = path.join(tempDir.path(), "main", `${workerId}.jsonl`);
		const timestamp = "2026-08-13T17:14:48.000Z";
		await Bun.write(rootSessionFile, "");
		await Bun.write(
			workerSessionFile,
			[
				{ type: "session", version: 3, id: workerId, timestamp, cwd: "/tmp" },
				{
					type: "session_init",
					id: "si",
					parentId: null,
					timestamp,
					systemPrompt: "system",
					task: "work",
					tools: ["read"],
				},
			]
				.map(entry => JSON.stringify(entry))
				.join("\n"),
		);
		const killed = sub(workerId, {
			parentId: MAIN_AGENT_ID,
			session: makeSessionStub().session,
			sessionFile: workerSessionFile,
			status: "running",
		});
		expect(await lifecycle.release(workerId, killed, { tombstone: true })).toBe(true);
		expect(await tombstoneExists(workerSessionFile)).toBe(true);

		const revived = makeSessionStub();
		const revive = vi.fn(async () => revived.session);
		coldFactory(async () => revive);

		// Concurrent sends to the killed agent share one reopen and one revive.
		const both = await Promise.all([lifecycle.ensureLive(workerId), lifecycle.ensureLive(workerId)]);

		expect(revive).toHaveBeenCalledTimes(1);
		expect(both).toEqual([revived.session, revived.session]);
		const live = registry.get(workerId);
		expect(live).not.toBe(killed);
		expect(live).toMatchObject({ status: "idle", session: revived.session, parentId: MAIN_AGENT_ID });
		// The killed generation stays fenced off from delayed work.
		expect(registry.setStatus(workerId, "running", killed)).toBe(false);
		// The kill marker is gone, so a restart lists the agent as parked again.
		expect(await tombstoneExists(workerSessionFile)).toBe(false);
		const restoredRegistry = new AgentRegistry();
		await registerPersistedSubagents(restoredRegistry, rootSessionFile);
		expect(restoredRegistry.get(workerId)?.status).toBe("parked");
	});

	it.each([undefined, { refused: "it ran isolated" }])(
		"a killed transcript no reviver can rebuild stays killed (%j)",
		async refusal => {
			using tempDir = TempDir.createSync("omp-lifecycle-reopen-refused-");
			const sessionFile = path.join(tempDir.path(), "Refused-Sub.jsonl");
			await Bun.write(sessionFile, "");
			const killed = sub("Refused-Sub", { session: makeSessionStub().session, sessionFile, status: "running" });
			expect(await lifecycle.release("Refused-Sub", killed, { tombstone: true })).toBe(true);
			coldFactory(async () => refusal);

			await expect(lifecycle.ensureLive("Refused-Sub")).rejects.toThrow(/cannot be resumed/);
			expect(registry.get("Refused-Sub")).toBe(killed);
			expect(killed.status).toBe("aborted");
			expect(await tombstoneExists(sessionFile)).toBe(true);
		},
	);

	it("tombstone release survives the dispose-path unregister racing the sidecar write (#10531)", async () => {
		using tempDir = TempDir.createSync("omp-lifecycle-tombstone-race-");
		const workerId = "Raced-Sub";
		const workerSessionFile = path.join(tempDir.path(), `${workerId}.jsonl`);
		await Bun.write(workerSessionFile, "");
		const stub = makeSessionStub();
		const ref = sub(workerId, { session: stub.session, sessionFile: workerSessionFile, status: "running" });

		// The dying subagent's own unregisterUnlessParked (sdk.ts) fires during the sidecar write await,
		// sparing a ref only when it is parked, or aborted AND detached.
		let injected = false;
		vi.spyOn(fsp, "writeFile").mockImplementation((async (target: string) => {
			if (injected || !target.endsWith(".tombstone")) return;
			injected = true;
			const cur = registry.get(workerId);
			if (cur && cur.status !== "parked" && !(cur.status === "aborted" && !cur.session)) {
				registry.unregister(workerId, cur);
			}
			await Bun.write(target, "");
		}) as typeof fsp.writeFile);

		expect(await lifecycle.release(workerId, ref, { tombstone: true })).toBe(true);
		expect(injected).toBe(true);
		expect(registry.get(workerId)).toMatchObject({ status: "aborted", session: null });
		expect(stub.disposeCalls()).toBe(1);
		expect(await tombstoneExists(workerSessionFile)).toBe(true);
	});

	it("tombstone release disposes the detached session when sidecar persistence fails", async () => {
		const stub = makeSessionStub();
		const ref = sub("Persist-Failure", { session: stub.session, status: "running" });
		const failure = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
		vi.spyOn(fsp, "writeFile").mockRejectedValueOnce(failure);

		await expect(lifecycle.release("Persist-Failure", ref, { tombstone: true })).rejects.toBe(failure);
		expect(stub.disposeCalls()).toBe(1);
		expect(registry.get("Persist-Failure")).toMatchObject({ status: "aborted", session: null });
	});

	it.each(["factory", "session"] as const)(
		"a cold revive whose %s resolves after dispose rejects without adopting, attaching, or arming a TTL",
		async stage => {
			vi.useFakeTimers();
			const id = `Cold-${stage}-Race`;
			const gate = Promise.withResolvers<void>();
			const revived = makeSessionStub();
			let reviverRan = false;
			sub(id);
			coldFactory(async () => {
				if (stage === "factory") await gate.promise;
				return async () => {
					reviverRan = true;
					if (stage === "session") await gate.promise;
					return revived.session;
				};
			}, TTL);

			const revival = lifecycle.ensureLive(id);
			await flushAsync();
			await lifecycle.dispose(Date.now());
			gate.resolve();

			await expect(revival).rejects.toThrow(/disposed/);
			// A session built for the disposed owner is disposed; none is built once the factory lost the race.
			expect(reviverRan).toBe(stage === "session");
			expect(revived.disposeCalls()).toBe(stage === "session" ? 1 : 0);
			expect(lifecycle.has(id)).toBe(false);
			expect(registry.get(id)?.session ?? null).toBeNull();
			expect(registry.get(id)?.status).not.toBe("idle");
			vi.advanceTimersByTime(TTL * 10);
			await flushAsync();
			expect(revived.disposeCalls()).toBe(stage === "session" ? 1 : 0);
		},
	);

	it("a new top-level owner can cold-revive after the previous global lifecycle was disposed", async () => {
		await lifecycle.dispose(Date.now());
		const revived = makeSessionStub();
		sub("Next-Owner");
		lifecycle = AgentLifecycleManager.global();
		coldFactory(async () => async () => revived.session);

		await expect(lifecycle.ensureLive("Next-Owner")).resolves.toBe(revived.session);
		expect(registry.get("Next-Owner")).toMatchObject({ status: "idle", session: revived.session });
		expect(revived.disposeCalls()).toBe(0);
	});
});
