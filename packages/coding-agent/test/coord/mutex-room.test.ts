/**
 * Mutexes of the coordination room: the room's unit runs in this process
 * behind in-memory tunnels, one {@link CoordLink} per simulated omp thread.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { CoordLink, CoordUnavailableError, claimPosition } from "../../src/coord/link";
import type { CoordState } from "../../src/coord/protocol";
import { CoordRoom } from "../../src/daemon/modules/coord";
import { LocalCoordRoom } from "../fixtures/coord-room";
import { delivered } from "../fixtures/local-module-daemon";

const links: CoordLink[] = [];

function instance(room: LocalCoordRoom, pid: number): CoordLink {
	const link = new CoordLink({ connect: async () => room.as(pid), pid, replyMs: 200 });
	links.push(link);
	return link;
}

/** Whether `granted` settled, and how. */
function watch(link: CoordLink, name: string, agent: string): { outcome: "waiting" | "granted" | "gone" } {
	const watched: { outcome: "waiting" | "granted" | "gone" } = { outcome: "waiting" };
	link.granted(name, agent).then(
		() => {
			watched.outcome = "granted";
		},
		() => {
			watched.outcome = "gone";
		},
	);
	return watched;
}

afterEach(() => {
	for (const link of links.splice(0)) link.stop();
});

describe("coordination mutexes", () => {
	it("gives a mutex to one agent at a time, in the order they asked, across instances and within one", async () => {
		const room = new LocalCoordRoom();
		const a = instance(room, 100);
		const b = instance(room, 200);
		const held = await a.acquire("gpu", "main", "benchmark");
		expect(claimPosition(held, 100, "main")).toBe(0);

		const second = await b.acquire("gpu", "main");
		const third = await a.acquire("gpu", "Worker");
		expect(claimPosition(second, 200, "main")).toBe(1);
		expect(claimPosition(third, 100, "Worker")).toBe(2);
		expect(third.holder).toMatchObject({ pid: 100, agent: "main", reason: "benchmark" });
		const bGranted = watch(b, "gpu", "main");
		const workerGranted = watch(a, "gpu", "Worker");
		// Another mutex is free meanwhile.
		expect(claimPosition(await b.acquire("deploy", "main"), 200, "main")).toBe(0);

		expect(await a.release("gpu", "main")).toBe(true);
		await delivered();
		expect([bGranted.outcome, workerGranted.outcome]).toEqual(["granted", "waiting"]);
		expect(await b.release("gpu", "main")).toBe(true);
		await delivered();
		expect(workerGranted.outcome).toBe("granted");
	});

	it("keeps a claim the agent already has, and reports a release of none", async () => {
		const room = new LocalCoordRoom();
		const a = instance(room, 100);
		await a.acquire("gpu", "main", "first");
		const again = await a.acquire("gpu", "main", "second");
		expect(again.holder.reason).toBe("first");
		expect(again.waiters).toEqual([]);
		expect(await a.release("gpu", "Worker")).toBe(false);
		expect(await instance(room, 200).release("gpu", "main")).toBe(false);
	});

	it("lets a waiter leave the line without disturbing the holder", async () => {
		const room = new LocalCoordRoom();
		const a = instance(room, 100);
		const b = instance(room, 200);
		await a.acquire("gpu", "main");
		await b.acquire("gpu", "main");
		expect(await b.release("gpu", "main")).toBe(true);
		expect(a.mutex("gpu")).toMatchObject({ holder: { pid: 100 }, waiters: [] });
	});

	it("drops every claim of an agent that ended, and tells its waits", async () => {
		const room = new LocalCoordRoom();
		const a = instance(room, 100);
		const b = instance(room, 200);
		await a.acquire("gpu", "Worker");
		await b.acquire("gpu", "main");
		await a.acquire("deploy", "main");
		await a.acquire("deploy", "Worker");
		const workerDeploy = watch(a, "deploy", "Worker");
		const bGpu = watch(b, "gpu", "main");

		a.releaseAgent("Worker");
		await delivered();
		expect(workerDeploy.outcome).toBe("gone");
		expect(bGpu.outcome).toBe("granted");
		expect(a.mutex("deploy")).toMatchObject({ holder: { agent: "main" }, waiters: [] });
	});

	it("hands an evicted mutex to the next in line", async () => {
		const room = new LocalCoordRoom();
		const a = instance(room, 100);
		const b = instance(room, 200);
		await a.acquire("gpu", "main");
		await b.acquire("gpu", "main");
		const told: unknown[] = [];
		a.onEvicted(eviction => told.push(eviction));
		b.onEvicted(eviction => told.push(eviction));
		const evicted = await b.evict("gpu");
		expect(evicted).toMatchObject({ pid: 100, agent: "main" });
		expect(told).toEqual([{ name: "gpu", agent: "main", by: 200 }]);
		expect(b.mutex("gpu")).toMatchObject({ holder: { pid: 200 }, waiters: [] });
		expect(await b.evict("free")).toBeUndefined();
	});

	it("shows each instance by the title it announced", async () => {
		const room = new LocalCoordRoom();
		const a = instance(room, 100);
		a.announce({ title: "deploy run", project: "/repo" });
		const b = instance(room, 200);
		await a.acquire("gpu", "main");
		await b.acquire("gpu", "main");
		expect(b.state?.instances).toEqual([{ pid: 100, title: "deploy run", project: "/repo" }, { pid: 200 }]);
	});

	it("keeps titles and reasons to one line without terminal controls", async () => {
		const room = new LocalCoordRoom();
		const a = instance(room, 100);
		a.announce({ title: "deploy\x1b[2J run\n<second line>" });
		const mutex = await a.acquire("gpu", "main", `bench\x07\t${"x".repeat(300)}`);
		expect(a.state?.instances[0]?.title).toBe("deploy [2J run <second line>");
		expect(mutex.holder.reason).toStartWith("bench x");
		expect(mutex.holder.reason).toHaveLength(200);
	});

	it("cuts a long reason before a surrogate pair, never through it", async () => {
		const room = new LocalCoordRoom();
		const a = instance(room, 100);
		const mutex = await a.acquire("gpu", "main", `${"a".repeat(198)}🙂tail`);
		expect(mutex.holder.reason?.isWellFormed()).toBe(true);
		expect(mutex.holder.reason).toBe(`${"a".repeat(198)}…`);
	});

	it("gives back the claims of an ended agent through a link that never attached", async () => {
		const room = new LocalCoordRoom();
		// One omp process, two threads: the worker thread's link holds the claim, the main thread's link has not attached.
		const worker = instance(room, 100);
		const mainThread = instance(room, 100);
		const b = instance(room, 200);
		await worker.acquire("gpu", "Worker");
		await b.acquire("gpu", "main");
		const bGranted = b.granted("gpu", "main");
		mainThread.releaseAgent("Worker");
		await bGranted;
		expect(b.mutex("gpu")).toMatchObject({ holder: { pid: 200, agent: "main" }, waiters: [] });
	});

	it("refuses to grant anything without the room", async () => {
		const offline = new CoordLink({
			connect: async () => {
				throw new Error("no daemon");
			},
		});
		links.push(offline);
		await expect(offline.acquire("gpu", "main")).rejects.toBeInstanceOf(CoordUnavailableError);

		const room = new LocalCoordRoom();
		room.version = undefined;
		await expect(instance(room, 100).acquire("gpu", "main")).rejects.toBeInstanceOf(CoordUnavailableError);
	});

	it("keeps what an instance holds across a daemon re-exec once it attaches again", async () => {
		const room = new LocalCoordRoom();
		const a = instance(room, 100);
		const b = instance(room, 200);
		await a.acquire("gpu", "main", "benchmark");
		await b.acquire("gpu", "main");
		const seen: (CoordState | undefined)[] = [];
		a.onChange(state => seen.push(state));

		await room.reexec();
		await delivered();
		expect(a.state).toBeUndefined();
		a.join();
		b.join();
		await delivered();
		await delivered();
		expect(a.mutex("gpu")).toMatchObject({
			holder: { pid: 100, agent: "main", reason: "benchmark" },
			waiters: [{ pid: 200 }],
		});
		expect(seen[0]).toBeUndefined();
	});
});

describe("coordination room grace", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const GRACE_MS = 30;
	const QUIET = { changed() {}, tell() {} };

	function room(): CoordRoom {
		return new CoordRoom(QUIET, GRACE_MS);
	}

	it("keeps the claims of an instance that comes back within the grace period", async () => {
		const state = room();
		state.attach(100);
		state.attach(200);
		state.handle(100, { t: "acquire", name: "gpu", agent: "main" });
		state.handle(200, { t: "acquire", name: "gpu", agent: "main" });
		// The relaunch: its only tunnel closes, a new one attaches.
		state.detach(100);
		expect(state.state().instances.find(instance => instance.pid === 100)).toMatchObject({ away: true });
		state.attach(100);
		vi.advanceTimersByTime(GRACE_MS * 2);
		expect(state.state().mutexes[0]).toMatchObject({ holder: { pid: 100 }, waiters: [{ pid: 200 }] });
		expect(state.state().instances.find(instance => instance.pid === 100)?.away).toBeUndefined();
	});

	it("gives the claims of an instance that stays away to the next in line", async () => {
		const state = room();
		state.attach(100);
		state.attach(100);
		state.attach(200);
		state.handle(100, { t: "acquire", name: "gpu", agent: "main" });
		state.handle(200, { t: "acquire", name: "gpu", agent: "main" });
		// One of its two tunnels (a worker thread's) closing is not leaving.
		state.detach(100);
		vi.advanceTimersByTime(GRACE_MS * 2);
		expect(state.state().mutexes[0]?.holder.pid).toBe(100);

		state.detach(100);
		expect(state.busy()).toBe(true);
		vi.advanceTimersByTime(GRACE_MS * 2);
		expect(state.state()).toEqual({
			mutexes: [{ name: "gpu", holder: expect.objectContaining({ pid: 200 }), waiters: [] }],
			instances: [{ pid: 200 }],
		});
	});

	it("drops restored claims of an instance that never attaches again", async () => {
		const before = room();
		before.attach(100);
		before.attach(200);
		before.handle(100, { t: "acquire", name: "gpu", agent: "main" });
		before.handle(200, { t: "acquire", name: "gpu", agent: "main" });
		const restored = new CoordRoom(QUIET, GRACE_MS, before.snapshot());
		before.dispose();
		restored.attach(200);
		vi.advanceTimersByTime(GRACE_MS * 2);
		expect(restored.state().mutexes).toEqual([
			{ name: "gpu", holder: expect.objectContaining({ pid: 200, agent: "main" }), waiters: [] },
		]);
	});

	it("ignores names that cannot name a mutex", () => {
		const state = room();
		state.attach(100);
		state.handle(100, { t: "acquire", name: "has space", agent: "main" });
		state.handle(100, { t: "acquire", name: "", agent: "main" });
		expect(state.busy()).toBe(false);
	});
});
