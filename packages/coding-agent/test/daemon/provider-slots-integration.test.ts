/**
 * The daemon `provider-slots` module across REAL processes: children spawned
 * as `bun` subprocesses share one provider lane (same isolated config root,
 * same provider id) through a real daemon in a private runtime dir. Each child
 * (test/fixtures/provider-slots-child.ts) plays one agent process — a main
 * session, a spawned subagent session, or explicit per-request priorities —
 * and parks its transport until the parent releases it, so a granted slot is
 * held from the handler's first byte to the reply's end and directly
 * observable in the marker order.
 *
 * Sequencing uses the daemon's own acknowledgments, not sleeps and not
 * client-side wire-writes: a child's `.enqueued` marker fires only after the
 * daemon provably processed its acquire line — a barrier acquire on a private
 * lane answers on the same tunnel after it (the unit handles a tunnel's lines
 * in order), so its grant is the server-side enqueue acknowledgment. Children
 * and gate directories are cleaned up in `finally`; a child that never
 * settles exits non-zero and fails the test through `expectChildrenExit0`.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { daemonClient, probeDaemon } from "../../src/daemon/client";
import { PROVIDER_SLOTS_KIND } from "../../src/daemon/modules/provider-slots";
import { IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "provider-slots-child.ts");

interface ChildRun {
	readonly role: string;
	readonly proc: ReturnType<typeof Bun.spawn>;
	readonly stderr: Promise<string>;
	command(line: string): Promise<void>;
}

let harness: IsolatedDaemon;
/** Isolated HOME for every child: one config root, so one lane per provider id. */
let home: string;
/** The parent's daemon client, for observing the provider-slots unit. */
let client: Awaited<ReturnType<typeof daemonClient>>;

beforeAll(async () => {
	harness = await IsolatedDaemon.create();
	// Up before any child dials, so none of them spawns a daemon of its own.
	client = await daemonClient();
	harness.track(client.welcome.daemon.pid);
	home = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-slots-home-"));
}, 120_000);

afterAll(async () => {
	await harness.dispose();
	await fsp.rm(home, { recursive: true, force: true });
}, 60_000);

/** Spawn one child process; `gateDir` receives its marker files. */
async function spawnChild(
	role: string,
	gateDir: string,
	options: { provider: string; mode?: "main" | "subagent"; priorities?: string; count?: number; limit?: number },
): Promise<ChildRun> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (typeof value !== "string") continue;
		// The child must not look like a test runtime, and must not inherit a
		// profile selection that would split the shared config root.
		if (key === "BUN_ENV" || key === "NODE_ENV" || key === "PI_TEST_RUNTIME" || key === "PI_PROFILE") continue;
		env[key] = value;
	}
	// One isolated config root for every child: same key, so same lane per provider.
	env.USERPROFILE = home;
	env.HOME = home;
	env.SLOTS_PROVIDER = options.provider;
	env.SLOTS_MODE = options.mode ?? "main";
	if (options.priorities !== undefined) env.SLOTS_PRIORITIES = options.priorities;
	if (options.count !== undefined) env.SLOTS_COUNT = String(options.count);
	if (options.limit !== undefined) env.SLOTS_LIMIT = String(options.limit);

	const proc = Bun.spawn([process.execPath, FIXTURE, role, gateDir], {
		stdin: "pipe",
		stdout: "ignore",
		stderr: "pipe",
		env,
	});
	return {
		role,
		proc,
		stderr: new Response(proc.stderr).text(),
		command: async line => {
			proc.stdin.write(`${line}\n`);
			await proc.stdin.flush();
		},
	};
}

const markerPath = (gateDir: string, name: string): string => path.join(gateDir, name);

async function awaitMarker(gateDir: string, child: ChildRun, name: string): Promise<void> {
	await waitFor(
		async () => {
			if (fs.existsSync(markerPath(gateDir, `${child.role}.${name}`))) return true;
			if (child.proc.exitCode !== null) {
				throw new Error(`child ${child.role} exited ${child.proc.exitCode} before ${name}: ${await child.stderr}`);
			}
			return false;
		},
		`${child.role}.${name}`,
		30_000,
	);
}

async function expectNoMarker(gateDir: string, name: string): Promise<void> {
	expect(fs.existsSync(markerPath(gateDir, name))).toBe(false);
}

/**
 * The daemon's acknowledgment that exactly `processes` children hold
 * provider-slots tunnels — used for withdraw/detach effects, never for queue
 * admission (the `.enqueued` markers cover that). Exact equality:
 * `awaitUnitDrained` ran first, so a count that includes anyone else means
 * the withdraw or drop is still pending.
 */
async function awaitLeases(processes: number, what: string): Promise<void> {
	await waitFor(
		async () => {
			const { units } = await client.request({ op: "list" });
			const unit = units.find(candidate => candidate.kind === PROVIDER_SLOTS_KIND);
			return (unit?.leases ?? 0) === processes;
		},
		`${processes} processes attached to the provider-slots unit (${what})`,
		30_000,
	);
}

/** No child of a previous test still holds a lease before the next one starts. */
async function awaitUnitDrained(): Promise<void> {
	await waitFor(
		async () => {
			const { units } = await client.request({ op: "list" });
			const unit = units.find(candidate => candidate.kind === PROVIDER_SLOTS_KIND);
			return (unit?.leases ?? 0) === 0;
		},
		"provider-slots unit drained between tests",
		30_000,
	);
}

async function expectChildrenExit0(children: ChildRun[]): Promise<void> {
	for (const child of children) {
		const code = await child.proc.exited;
		if (code !== 0) throw new Error(`child ${child.role} exited ${code}: ${await child.stderr}`);
	}
}

async function killChildren(children: ChildRun[]): Promise<void> {
	for (const child of children) {
		try {
			child.proc.kill("SIGKILL");
		} catch {}
	}
	await Promise.all(
		children.map(async child => {
			try {
				await child.proc.exited;
			} catch {}
		}),
	);
}

/** Every request is parked until released, so exactly one waiter can start per freed slot: order is unambiguous. */
async function runChildren(
	roles: Array<{
		role: string;
		options: { provider: string; mode?: "main" | "subagent"; priorities?: string; count?: number; limit?: number };
	}>,
	drive: (gateDir: string, children: Record<string, ChildRun>) => Promise<void>,
): Promise<void> {
	await awaitUnitDrained();
	const gateDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-slots-gate-"));
	const children: ChildRun[] = [];
	const byRole: Record<string, ChildRun> = {};
	for (const { role, options } of roles) {
		const child = await spawnChild(role, gateDir, options);
		children.push(child);
		byRole[role] = child;
	}
	try {
		await Promise.all(children.map(child => awaitMarker(gateDir, child, "up")));
		await drive(gateDir, byRole);
		await expectChildrenExit0(children);
	} finally {
		await killChildren(children);
		await fsp.rm(gateDir, { recursive: true, force: true });
	}
}

describe("provider slots across real processes", () => {
	it("grants the queued main session before the earlier-queued subagent", async () => {
		await runChildren(
			[
				{ role: "holder", options: { provider: "p-order" } },
				{ role: "sub", options: { provider: "p-order", mode: "subagent" } },
				{ role: "main", options: { provider: "p-order" } },
			],
			async (gateDir, children) => {
				await children.holder.command("go");
				await awaitMarker(gateDir, children.holder, "1.start");
				await children.sub.command("go");
				await awaitMarker(gateDir, children.sub, "1.enqueued");
				await children.main.command("go");
				await awaitMarker(gateDir, children.main, "1.enqueued");

				await children.holder.command("release 1");
				await awaitMarker(gateDir, children.main, "1.start");
				await expectNoMarker(gateDir, "sub.1.start");
				await children.main.command("release 1");
				await awaitMarker(gateDir, children.main, "1.done");
				await awaitMarker(gateDir, children.sub, "1.start");
				await children.sub.command("release 1");
				await awaitMarker(gateDir, children.sub, "1.done");
			},
		);
	}, 120_000);

	it("keeps FIFO between equal-priority requests from different processes", async () => {
		await runChildren(
			[
				{ role: "holder", options: { provider: "p-fifo" } },
				{ role: "first", options: { provider: "p-fifo" } },
				{ role: "second", options: { provider: "p-fifo" } },
			],
			async (gateDir, children) => {
				await children.holder.command("go");
				await awaitMarker(gateDir, children.holder, "1.start");
				await children.first.command("go");
				await awaitMarker(gateDir, children.first, "1.enqueued");
				await children.second.command("go");
				await awaitMarker(gateDir, children.second, "1.enqueued");

				await children.holder.command("release 1");
				await awaitMarker(gateDir, children.first, "1.start");
				await expectNoMarker(gateDir, "second.1.start");
				await children.first.command("release 1");
				await awaitMarker(gateDir, children.first, "1.done");
				await awaitMarker(gateDir, children.second, "1.start");
				await children.second.command("release 1");
				await awaitMarker(gateDir, children.second, "1.done");
			},
		);
	}, 120_000);

	it("asks the broker before the local slot: a process's high-priority waiter beats another process's earlier low-priority one", async () => {
		await runChildren(
			[
				{ role: "busy", options: { provider: "p-invert", priorities: "0,5" } },
				{ role: "late", options: { provider: "p-invert", priorities: "0" } },
			],
			async (gateDir, children) => {
				await children.busy.command("go 1");
				await awaitMarker(gateDir, children.busy, "1.start");
				await children.busy.command("go 2");
				// The priority-5 waiter's second acquire is queue-admitted at the
				// daemon (server-confirmed marker) before the later one.
				await awaitMarker(gateDir, children.busy, "2.enqueued");
				await children.late.command("go");
				await awaitMarker(gateDir, children.late, "1.enqueued");

				// The shared lane frees: the daemon has the priority-5 request
				// queued (broker-first) and grants it, not the earlier priority-0
				// one from the other process. Under local-first acquire the
				// priority-5 request would still be waiting for its process's own
				// slot and the other process's request would take the lane.
				await children.busy.command("release 1");
				await awaitMarker(gateDir, children.busy, "2.start");
				await expectNoMarker(gateDir, "late.1.start");
				await children.busy.command("release 2");
				await awaitMarker(gateDir, children.busy, "2.done");
				await awaitMarker(gateDir, children.late, "1.start");
				await children.late.command("release 1");
				await awaitMarker(gateDir, children.late, "1.done");
			},
		);
	}, 120_000);

	it("runs independent provider lanes in parallel", async () => {
		await runChildren(
			[
				{ role: "laneA", options: { provider: "p-lane-a" } },
				{ role: "laneB", options: { provider: "p-lane-b" } },
			],
			async (gateDir, children) => {
				await children.laneA.command("go");
				await awaitMarker(gateDir, children.laneA, "1.start");
				await children.laneB.command("go");
				// A saturated lane never blocks another provider's lane.
				await awaitMarker(gateDir, children.laneB, "1.start");
				await children.laneA.command("release 1");
				await children.laneB.command("release 1");
				await awaitMarker(gateDir, children.laneA, "1.done");
				await awaitMarker(gateDir, children.laneB, "1.done");
			},
		);
	}, 120_000);

	it("withdraws an aborted request so the next waiter gets the slot", async () => {
		await runChildren(
			[
				{ role: "holder", options: { provider: "p-cancel" } },
				{ role: "quitter", options: { provider: "p-cancel" } },
				{ role: "next", options: { provider: "p-cancel" } },
			],
			async (gateDir, children) => {
				await children.holder.command("go");
				await awaitMarker(gateDir, children.holder, "1.start");
				await children.quitter.command("go");
				await awaitMarker(gateDir, children.quitter, "1.enqueued");

				await children.quitter.command("abort");
				await awaitMarker(gateDir, children.quitter, "1.abort");
				// The withdraw (and the tunnel drop that follows it) is done once the
				// quitter's lease is back: only the holder remains attached.
				await awaitLeases(1, "holder only after withdraw");
				await children.next.command("go");
				await awaitMarker(gateDir, children.next, "1.enqueued");

				await children.holder.command("release 1");
				await awaitMarker(gateDir, children.next, "1.start");
				await expectNoMarker(gateDir, "quitter.1.start");
				await children.next.command("release 1");
				await awaitMarker(gateDir, children.next, "1.done");
			},
		);
	}, 120_000);

	it("respects each process's own in-flight limit when the limits differ", async () => {
		await runChildren(
			[
				// "wide" allows two of its own requests at once; "narrow" allows one.
				{ role: "wide", options: { provider: "p-limits", count: 3, limit: 2 } },
				{ role: "narrow", options: { provider: "p-limits", limit: 1 } },
			],
			async (gateDir, children) => {
				await children.wide.command("go 1");
				await awaitMarker(gateDir, children.wide, "1.start");
				await children.wide.command("go 2");
				// A limit-2 process runs two requests concurrently on the one lane.
				await awaitMarker(gateDir, children.wide, "2.start");
				await children.narrow.command("go");
				await awaitMarker(gateDir, children.narrow, "1.enqueued");
				// The narrow request is in the daemon's queue (server-confirmed) but
				// stays queued: two run, and its own limit is one.
				await expectNoMarker(gateDir, "narrow.1.start");

				await children.wide.command("release 1");
				await awaitMarker(gateDir, children.wide, "1.done");
				// One lane slot is free, but the narrow request still waits: by its own
				// limit it cannot run alongside the remaining wide request.
				await expectNoMarker(gateDir, "narrow.1.start");
				await children.wide.command("go 3");
				// The wide process's third acquire (limit 2) passes the queued narrow
				// one (limit 1) — the documented sharing rule — once it is on the wire.
				await awaitMarker(gateDir, children.wide, "3.enqueued");
				await awaitMarker(gateDir, children.wide, "3.start");
				await expectNoMarker(gateDir, "narrow.1.start");

				await children.wide.command("release 2");
				await awaitMarker(gateDir, children.wide, "2.done");
				await children.wide.command("release 3");
				await awaitMarker(gateDir, children.wide, "3.done");
				// The lane is empty now, and only now the narrow request runs.
				await awaitMarker(gateDir, children.narrow, "1.start");
				await children.narrow.command("release 1");
				await awaitMarker(gateDir, children.narrow, "1.done");
			},
		);
	}, 120_000);

	it("re-queues a queued backlog across a daemon restart, so a foreground waiter is not held behind it", async () => {
		await runChildren(
			[
				{ role: "holder", options: { provider: "p-restart" } },
				{ role: "bg", options: { provider: "p-restart", mode: "subagent", count: 3 } },
				{ role: "fg", options: { provider: "p-restart" } },
			],
			async (gateDir, children) => {
				// One streaming main request holds the capped lane; a three-request
				// subagent backlog (priority 0) is queue-admitted at the daemon.
				await children.holder.command("go");
				await awaitMarker(gateDir, children.holder, "1.start");
				await children.bg.command("go");
				await awaitMarker(gateDir, children.bg, "1.enqueued");
				await awaitMarker(gateDir, children.bg, "2.enqueued");
				await awaitMarker(gateDir, children.bg, "3.enqueued");

				// The daemon is replaced. The lost link lets the queued backlog go
				// ahead (the fail-open fallback): the subagent's first request takes its
				// local slot and streams; the other two stay queued in the child.
				const daemonPid = client.welcome.daemon.pid;
				process.kill(daemonPid, "SIGKILL");
				await waitFor(() => !isAlive(daemonPid), "the replaced daemon to exit");
				await awaitMarker(gateDir, children.bg, "1.start");
				// The children re-attach (their client connection re-dials and one of
				// them spawns the replacement daemon); the parent only observes — a
				// probe never spawns. Both re-attached children hold leases again.
				await waitFor(
					async () => {
						const probe = await probeDaemon();
						if (!probe) return false;
						try {
							if (probe.welcome.daemon.pid === daemonPid) return false;
							harness.track(probe.welcome.daemon.pid);
							const { units } = await probe.request({ op: "list" });
							return (units.find(candidate => candidate.kind === PROVIDER_SLOTS_KIND)?.leases ?? 0) >= 2;
						} finally {
							probe.close();
						}
					},
					"the replacement daemon with the holder and subagent re-attached",
					60_000,
				);

				// A foreground request queues after the restart. The re-queued backlog
				// (priority 0) must not be adopted as running ahead of it: the foreground
				// waiter competes on priority, not behind a phantom reservation.
				await children.fg.command("go");
				await awaitMarker(gateDir, children.fg, "1.enqueued");

				// Drain what the outage left genuinely running: the adopted holder
				// and the fail-opened first subagent request. Under the pre-fix
				// behavior the whole backlog was adopted as running, so a foreground
				// waiter would block behind every parked background stream; with the
				// fix the backlog is re-queued (priority 0), and the foreground grant
				// needs only the two real streams — it arrives while the backlog is
				// still parked and unfinished.
				await children.holder.command("release 1");
				await awaitMarker(gateDir, children.holder, "1.done");
				await children.bg.command("release 1");
				await awaitMarker(gateDir, children.bg, "1.done");
				await awaitMarker(gateDir, children.fg, "1.start");
				// Strengthened (rev 9): the re-queued background requests must not even
				// have STARTED while the foreground request holds the recovered lane —
				// stale fail-open admissions cannot dispatch without fresh admission.
				await expectNoMarker(gateDir, "bg.2.start");
				await expectNoMarker(gateDir, "bg.3.start");

				// The foreground request finishes, then the backlog drains in order —
				// no leaked reservations: every request settles and all children exit 0.
				await children.fg.command("release 1");
				await awaitMarker(gateDir, children.fg, "1.done");
				await awaitMarker(gateDir, children.bg, "2.start");
				await children.bg.command("release 2");
				await awaitMarker(gateDir, children.bg, "2.done");
				await children.bg.command("release 3");
				await awaitMarker(gateDir, children.bg, "3.done");
			},
		);
	}, 180_000);
});
