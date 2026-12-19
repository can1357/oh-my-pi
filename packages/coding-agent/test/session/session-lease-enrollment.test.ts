/**
 * Offline lease enrollment against a scripted broker at the lease transport boundary.
 *
 * Each test swaps the worker-backed transport for an in-process fake bound to its own
 * private daemon dir. Nothing reaches a real daemon. Fake timers drive the retry
 * interval and `performance.now()`, the clock the per-endpoint retry deadlines read.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonEndpoint } from "../../src/daemon/paths";
import { DAEMON_DIR_ENV } from "../../src/daemon/protocol";
import { claimLease, type LeaseHandle } from "../../src/session/lease-client";
import * as transport from "../../src/session/lease-transport";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

type LeaseReply = transport.LeaseReply;

/** The broker's answer to one claim. "own" applies the broker's ownership rule. */
type ClaimStep =
	| "own"
	| {
			reply: LeaseReply;
			/** The broker registered the claim before the reply went missing. */
			recorded?: boolean;
			/** The connection dies right after this reply, as when the worker reports loss. */
			drop?: boolean;
	  };

class FakeConnection implements transport.LeaseTransport {
	#lost = false;

	constructor(
		readonly endpoint: string,
		readonly broker: FakeBroker,
		readonly onClose: (client: transport.LeaseTransport) => void,
	) {}

	get lost(): boolean {
		return this.#lost;
	}

	request(request: transport.LeaseRequest): LeaseReply {
		// The worker bridge gives this answer on a connection it already knows is dead.
		if (this.#lost) return { kind: "lost", error: "Session lease daemon connection was lost", claimSubmitted: false };
		return this.broker.handle(request, this);
	}

	close(): void {
		if (this.#lost) return;
		this.#lost = true;
		this.broker.forget(this);
		this.onClose(this);
	}
}

/** One endpoint's broker. Like the daemon, it drops every claim of a connection that closes. */
class FakeBroker {
	online = false;
	opened = 0;
	readonly holders = new Map<string, FakeConnection | "rival">();
	readonly claims: { key: string; at: number }[] = [];
	readonly releases: string[] = [];
	rule: (key: string) => ClaimStep = () => "own";
	readonly #connections = new Set<FakeConnection>();

	constructor(readonly clock: () => number) {}

	connect(endpoint: string, onClose: (client: transport.LeaseTransport) => void): FakeConnection | undefined {
		if (!this.online) return undefined;
		this.opened++;
		const connection = new FakeConnection(endpoint, this, onClose);
		this.#connections.add(connection);
		return connection;
	}

	handle(request: transport.LeaseRequest, connection: FakeConnection): LeaseReply {
		switch (request.method) {
			case "claim": {
				const { key } = request.params;
				this.claims.push({ key, at: this.clock() });
				const step = this.rule(key);
				if (step === "own") {
					const holder = this.holders.get(key);
					if (holder && holder !== connection) return { kind: "result", value: false };
					this.holders.set(key, connection);
					return { kind: "result", value: true };
				}
				if (step.recorded) this.holders.set(key, connection);
				if (step.drop) connection.close();
				return step.reply;
			}
			case "release":
				this.releases.push(request.params.key);
				if (this.holders.get(request.params.key) === connection) this.holders.delete(request.params.key);
				return { kind: "result", value: undefined };
			case "updateOwner":
				return { kind: "result", value: undefined };
			case "probe":
				return { kind: "result", value: request.params.ids.map(id => this.holders.has(`session:${id}`)) };
		}
	}

	forget(connection: FakeConnection): void {
		this.#connections.delete(connection);
		for (const [key, holder] of this.holders) if (holder === connection) this.holders.delete(key);
	}

	/** The daemon went away under every open connection. */
	dropAll(): void {
		for (const connection of this.#connections) connection.close();
	}

	claimsOf(key: string): number {
		return this.claims.filter(claim => claim.key === key).length;
	}

	ownedByUs(key: string): boolean {
		return this.holders.get(key) instanceof FakeConnection;
	}
}

interface Scenario {
	dir: TempDir;
	profile: string;
	storage: FileSessionStorage;
	broker: FakeBroker;
	/** Milliseconds of fake time since the scenario started. */
	now(): number;
	tick(ms?: number): void;
	/** Run `fn` with the daemon target at another private endpoint, served by its own broker. */
	at<T>(sub: string, fn: (broker: FakeBroker) => T): T;
}

/**
 * Runs `body` against fake brokers. The body must release every lease it takes. The
 * module's retry interval then stops before real timers return.
 */
async function scenario(body: (s: Scenario) => void | Promise<void>): Promise<void> {
	await using harness = await IsolatedDaemon.create(); // Never started. Only its private dir and env are used.
	using dir = TempDir.createSync("omp-lease-enroll-");
	const brokers = new Map<string, FakeBroker>();
	const open = vi
		.spyOn(transport, "openLeaseTransport")
		.mockImplementation((target, _onControl, onClose) =>
			brokers.get(target.endpoint)?.connect(target.endpoint, onClose),
		);
	vi.useFakeTimers();
	try {
		const start = performance.now();
		const now = () => performance.now() - start;
		const broker = new FakeBroker(now);
		brokers.set(daemonEndpoint(), broker);
		await body({
			dir,
			profile: dir.path(),
			storage: new FileSessionStorage(dir.path()),
			broker,
			now,
			tick: (ms = 500) => vi.advanceTimersByTime(ms),
			at: (sub, fn) => {
				process.env[DAEMON_DIR_ENV] = path.join(harness.dir, sub);
				try {
					let peer = brokers.get(daemonEndpoint());
					if (!peer) brokers.set(daemonEndpoint(), (peer = new FakeBroker(now)));
					return fn(peer);
				} finally {
					process.env[DAEMON_DIR_ENV] = harness.dir;
				}
			},
		});
	} finally {
		vi.useRealTimers();
		open.mockRestore();
	}
}

const line = (n: number) => `${JSON.stringify({ type: "marker", n })}\n`;

/** Claim a managed session lease and open its publish descriptor, as SessionManager does. */
function managedSession(s: Scenario, name: string) {
	const id = `${name}-${Bun.randomUUIDv7()}`;
	const file = s.dir.join(`${name}.jsonl`);
	const key = `session:${id}`;
	const lease = claimLease(s.profile, key, { share: true, managed: true, session: { id, file } });
	expect(lease).not.toBeNull();
	const writer = s.storage.openWriter(file, { managed: true });
	if (!writer.appendSync) throw new Error("File-backed test writer requires synchronous append");
	return {
		key,
		lease: lease!,
		append: writer.appendSync.bind(writer),
		read: () => fs.readFileSync(file, "utf-8"),
		async close() {
			// A fenced writer reports its recorded error on close, after it releases its lease.
			await writer.close().catch(() => {});
			lease!.release();
		},
	};
}

const lostBeforeSubmit: ClaimStep = {
	reply: { kind: "lost", error: "Session lease daemon connection was lost", claimSubmitted: false },
	drop: true,
};

describe("offline session lease enrollment outcomes", () => {
	const refusals: { name: string; arrange: (broker: FakeBroker, key: string) => void }[] = [
		{
			name: "a broker rejection",
			arrange: (broker, key) => {
				broker.rule = k =>
					k === key ? { reply: { kind: "rejected", error: "Session lease profile is frozen" } } : "own";
			},
		},
		{
			name: "a rejection followed by connection loss",
			arrange: (broker, key) => {
				broker.rule = k =>
					k === key
						? { reply: { kind: "rejected", error: "Session lease profile is frozen" }, drop: true }
						: "own";
			},
		},
		{
			name: "another writer's claim",
			arrange: (broker, key) => {
				broker.holders.set(key, "rival");
			},
		},
		{
			name: "a false reply followed by connection loss",
			arrange: (broker, key) => {
				broker.holders.set(key, "rival");
				broker.rule = k => (k === key ? { reply: { kind: "result", value: false }, drop: true } : "own");
			},
		},
		...[null, undefined, "granted", 1, [true], {}].map(value => ({
			name: `a malformed claim reply ${JSON.stringify(value) ?? "undefined"}`,
			arrange: (broker: FakeBroker, key: string) => {
				broker.rule = k => (k === key ? { reply: { kind: "result", value } as unknown as LeaseReply } : "own");
			},
		})),
	];

	for (const { name, arrange } of refusals) {
		it(`fences an offline writer for good after ${name}`, async () => {
			await scenario(async s => {
				const session = managedSession(s, "refused");
				try {
					session.append(line(1)); // The broker is still down, and offline writes stay legal.
					arrange(s.broker, session.key);
					s.broker.online = true;
					s.tick();
					expect(s.broker.claimsOf(session.key)).toBe(1);
					expect(() => session.append(line(2))).toThrow();
					expect(() => session.lease.assertHeld()).toThrow();
					expect(s.broker.ownedByUs(session.key)).toBe(false);
					// A definitive answer leaves the retry queue, even when a later connection is healthy.
					s.tick(120_000);
					expect(s.broker.claimsOf(session.key)).toBe(1);
					expect(() => session.lease.assertHeld()).toThrow();
					expect(session.read()).toBe(line(1));
				} finally {
					await session.close();
				}
				// The refused writer never owned the key and so never releases it.
				expect(s.broker.releases).not.toContain(session.key);
				expect(s.broker.ownedByUs(session.key)).toBe(false);
				// The last release lifts that lease's fence from the profile.
				const next = claimLease(s.profile, `session:after-${Bun.randomUUIDv7()}`, { share: false });
				expect(next).not.toBeNull();
				next!.release();
			});
		});
	}

	it("fences a writer whose submitted claim lost its reply until the broker grants it", async () => {
		await scenario(async s => {
			const session = managedSession(s, "uncertain");
			try {
				session.append(line(1));
				let replies = 0;
				s.broker.rule = k =>
					k === session.key && replies++ === 0
						? {
								reply: { kind: "lost", error: "Session lease claim timed out", claimSubmitted: true },
								recorded: true,
								drop: true,
							}
						: "own";
				s.broker.online = true;
				s.tick();
				expect(s.broker.claimsOf(session.key)).toBe(1);
				// The broker may have granted it. A timeout is never ownership.
				expect(() => session.lease.assertHeld()).toThrow();
				expect(() => session.append(line(2))).toThrow();
				expect(s.broker.ownedByUs(session.key)).toBe(false); // The dead connection took its claim along.
				s.tick();
				expect(s.broker.claimsOf(session.key)).toBe(2);
				expect(s.broker.ownedByUs(session.key)).toBe(true);
				session.lease.assertHeld();
				expect(session.read()).toBe(line(1));
			} finally {
				await session.close();
			}
			expect(s.broker.releases).toContain(session.key);
		});
	});

	it("keeps the fence when another writer wins the claim after a lost reply", async () => {
		await scenario(async s => {
			const session = managedSession(s, "uncertain-lost");
			try {
				session.append(line(1));
				let replies = 0;
				s.broker.rule = k =>
					k === session.key && replies++ === 0
						? {
								reply: { kind: "lost", error: "Session lease claim timed out", claimSubmitted: true },
								drop: true,
							}
						: "own";
				s.broker.online = true;
				s.tick();
				s.broker.holders.set(session.key, "rival");
				s.tick(120_000);
				expect(s.broker.claimsOf(session.key)).toBe(2);
				expect(() => session.lease.assertHeld()).toThrow();
				expect(() => session.append(line(2))).toThrow();
				expect(session.read()).toBe(line(1));
			} finally {
				await session.close();
			}
			expect(s.broker.holders.get(session.key)).toBe("rival");
		});
	});

	it("keeps writing offline through repeated losses before submission, then enrolls", async () => {
		await scenario(async s => {
			const session = managedSession(s, "transient");
			try {
				let replies = 0;
				s.broker.rule = k => (k === session.key && replies++ < 5 ? lostBeforeSubmit : "own");
				s.broker.online = true;
				let written = "";
				for (let n = 0; n < 200 && !s.broker.ownedByUs(session.key); n++) {
					s.tick();
					session.append(line(n));
					written += line(n);
				}
				expect(s.broker.claimsOf(session.key)).toBe(6);
				expect(s.broker.ownedByUs(session.key)).toBe(true);
				session.lease.assertHeld();
				expect(session.read()).toBe(written);
			} finally {
				await session.close();
			}
		});
	});

	it("keeps a granted handle fenced after its connection drops", async () => {
		await scenario(async s => {
			s.broker.online = true;
			const key = `session:granted-${Bun.randomUUIDv7()}`;
			const lease = claimLease(s.profile, key, { share: true, managed: true });
			expect(lease).not.toBeNull();
			try {
				expect(s.broker.ownedByUs(key)).toBe(true);
				s.broker.dropAll();
				expect(() => lease!.assertHeld()).toThrow("connection was lost");
				// Losing a granted lease queues no enrollment. Nothing claims the key again.
				s.tick(120_000);
				expect(s.broker.claimsOf(key)).toBe(1);
				expect(() => lease!.assertHeld()).toThrow("connection was lost");
			} finally {
				lease!.release();
			}
			expect(s.broker.releases).not.toContain(key);
		});
	});

	const drops: { name: string; step: ClaimStep }[] = [
		{ name: "before a later claim was sent", step: lostBeforeSubmit },
		{
			name: "right after a later grant",
			step: { reply: { kind: "result", value: true }, recorded: true, drop: true },
		},
	];

	for (const { name, step } of drops) {
		it(`enrolls again the claims of a pass whose connection dropped ${name}`, async () => {
			await scenario(async s => {
				const first = managedSession(s, "first");
				const second = managedSession(s, "second");
				try {
					first.append(line(1));
					let replies = 0;
					s.broker.rule = k => (k === second.key && replies++ === 0 ? step : "own");
					s.broker.online = true;
					s.tick();
					// The broker granted the first claim, then dropped it with the connection.
					expect(s.broker.claimsOf(first.key)).toBe(1);
					expect(s.broker.ownedByUs(first.key)).toBe(false);
					expect(() => first.lease.assertHeld()).toThrow();
					s.tick(2_000);
					expect(s.broker.claimsOf(first.key)).toBe(2);
					expect(s.broker.ownedByUs(first.key)).toBe(true);
					expect(s.broker.ownedByUs(second.key)).toBe(true);
					first.lease.assertHeld();
					second.lease.assertHeld();
					first.append(line(2));
					expect(first.read()).toBe(line(1) + line(2));
				} finally {
					await second.close();
					await first.close();
				}
			});
		});
	}

	it("publishes the entries a fenced session kept once the broker grants its claims", async () => {
		await scenario(async s => {
			const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
			setAgentDir(s.dir.join("agent"));
			const manager = SessionManager.create(s.dir.path(), s.dir.join("sessions"), s.storage);
			const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
			try {
				await manager.ensureOnDisk();
				const file = manager.getSessionFile()!;
				const entries = () =>
					fs
						.readFileSync(file, "utf-8")
						.split("\n")
						.filter(Boolean)
						.slice(2)
						.map(text => JSON.parse(text))
						.map(entry => [entry.id, entry.parentId, entry.message?.content]);
				const before = manager.appendMessage(user("before"));
				let replies = 0;
				s.broker.rule = () =>
					replies++ === 0
						? {
								reply: { kind: "lost", error: "Session lease claim timed out", claimSubmitted: true },
								recorded: true,
								drop: true,
							}
						: "own";
				s.broker.online = true;
				s.tick();
				// The fence keeps this entry in memory and the journal at its last legal state.
				const during = manager.appendMessage(user("during"));
				expect(entries()).toEqual([[before, null, "before"]]);
				s.tick(2_000);
				const after = manager.appendMessage(user("after"));
				await manager.close();
				expect(entries()).toEqual([
					[before, null, "before"],
					[during, before, "during"],
					[after, during, "after"],
				]);
			} finally {
				await manager.close().catch(() => undefined);
				if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
				__resetDirsFromEnvForTests();
			}
		});
	});

	it("backs off each unavailable endpoint on its own bounded schedule", async () => {
		await scenario(async s => {
			const a = s.broker;
			a.rule = () => lostBeforeSubmit; // A accepts each connection and drops it before the claim is sent.
			const leaseA = claimLease(s.profile, "session:a", { share: true, managed: true });
			let leaseB: LeaseHandle | null = s.at("b", () =>
				claimLease(s.profile, "session:b", { share: true, managed: true }),
			);
			let leaseC: LeaseHandle | null = s.at("c", () =>
				claimLease(s.profile, "session:c", { share: true, managed: true }),
			);
			expect(leaseA).not.toBeNull();
			expect(leaseB).not.toBeNull();
			expect(leaseC).not.toBeNull();
			const b = s.at("b", peer => peer);
			try {
				a.online = true;
				let foreground: string[] | undefined;
				while (s.now() < 200_000) {
					s.tick();
					if (s.now() === 20_000) b.online = true;
					if (s.now() === 30_000) {
						leaseB!.release();
						leaseB = null;
					}
					if (s.now() === 40_000) {
						leaseC!.release(); // C never came up. Dropping its pending lease must not reset A's deadline.
						leaseC = null;
					}
					if (s.now() === 50_000) {
						// A foreground claim reaches the broker but must not retry A's pending lease early.
						const before = a.claims.length;
						let direct: LeaseHandle | null = null;
						try {
							direct = claimLease(s.profile, "session:foreground", { share: false });
						} catch {
							// The fake broker dropped it. Refusing is fine, and granting would fail below.
						}
						expect(direct).toBeNull();
						foreground = a.claims.slice(before).map(claim => claim.key);
					}
				}
				expect(foreground).toEqual(["session:foreground"]);
				const attempts = a.claims.filter(claim => claim.key === "session:a").map(claim => claim.at);
				const gaps = attempts.slice(1).map((at, i) => at - attempts[i]);
				expect(attempts[0]).toBe(500);
				expect(gaps).toEqual(gaps.map((_, i) => Math.min(500 * 2 ** i, 60_000)));
				expect(gaps.at(-1)).toBe(60_000);
				// One fresh connection per attempt, plus the foreground one.
				expect(a.opened).toBe(attempts.length + 1);
				// B enrolled on its first tick after it came up, during A's long backoff.
				expect(b.claims).toEqual([{ key: "session:b", at: 20_500 }]);
				expect(b.releases).toEqual(["session:b"]);
				expect(() => leaseA!.assertHeld()).not.toThrow();
			} finally {
				leaseC?.release();
				leaseB?.release();
				leaseA!.release();
			}
		});
	});
});
