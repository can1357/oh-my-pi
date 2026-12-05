/**
 * The daemon's waits and deadlines run on the monotonic clock: a step of the
 * wall clock (an NTP correction, a VM resumed from a snapshot) neither holds
 * them past their length nor ends them early. Each case moves `Date.now` of
 * this process alone; `performance.now` and timers keep real time. The unit
 * table, the lock wait and the modules' own waits run in this process; the
 * client's start wait and a service's ready wait run here against a real
 * daemon, whose clock is not moved, and the smoke test's exit wait against an
 * endpoint standing in for one. The waits are real: fake timers would move the
 * monotonic clock with the wall clock, and the daemon process runs on its own
 * timers.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLock, IpcServer } from "@oh-my-pi/pi-natives";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { canonicalProjectDir, daemonClient, isolateDaemonForSmokeTest } from "../../src/daemon/client";
import * as daemonLaunch from "../../src/daemon/launch";
import type { DaemonModule, ModuleClient, ModuleContext, ModuleUnit } from "../../src/daemon/module";
import { lspModule } from "../../src/daemon/modules/lsp";
import { DaemonMutex } from "../../src/daemon/modules/mutex";
import { PersistCadence, predictModule } from "../../src/daemon/modules/predict";
import { DaemonProviderSlots } from "../../src/daemon/modules/provider-slots";
import { daemonEndpoint, daemonLockPath, daemonTokenPath } from "../../src/daemon/paths";
import {
	DAEMON_PROTOCOL_VERSION,
	DAEMON_RESUME_ENV,
	type DaemonClient,
	type DaemonOp,
	type DaemonResult,
	GLOBAL_SCOPE,
	projectScope,
	type UnitSnapshot,
} from "../../src/daemon/protocol";
import { startDaemonFromEnvironment } from "../../src/daemon/server";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";
import { startService } from "../../src/launch/services";
import { LSP_MODULE_KIND, LSP_STARTUP_MAX_MS } from "../../src/lsp/mux/protocol";
import * as foreignHistory from "../../src/predict/foreign-history";
import { textPredictKey } from "../../src/predict/protocol";
import * as smolLmWeights from "../../src/predict/smollm-weights";
import type { ToolSession } from "../../src/tools";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { until } from "../fixtures/daemon-proc-harness";

setDefaultTimeout(60_000);

/** How far the wall clock steps: longer than every wait here but the LSP startup window, so a wait it moved is plain. */
const STEP_MS = 60_000;
const STEPS = [
	["back", -STEP_MS],
	["forward", STEP_MS],
] as const;
/** A timer may fire a fraction of a millisecond before the monotonic deadline it was armed for. */
const TIMER_SLACK_MS = 25;
/** How long past its length a wait may end on a loaded machine before it counts as held by the step. */
const LOAD_SLACK_MS = 10_000;
const LEASE_GRACE_MS = 1_000;
/**
 * `server.ts`'s wait for the lock a re-exec'ing daemon hands over, `client.ts`'s for a daemon it
 * starts, and its smoke test's for the daemon to exit.
 */
const LOCK_HANDOVER_TIMEOUT_MS = 10_000;
const START_TIMEOUT_MS = 10_000;
const SMOKE_DAEMON_EXIT_MS = 10_000;
/** When those waits see the step: after they began, long before they end (a real delay, as the waits are real). */
const STEP_AFTER_MS = 500;
const READY_TIMEOUT_MS = 1_000;
/** How long the wait request waits before it is written: a busy or descheduled client. */
const HANDOFF_MS = 600;
/** How long the daemon takes to stop a service that ignores SIGTERM before it launches the one replacing it. */
const REPLACE_TEARDOWN_MS = 2_000;
/** How long the shared client takes to launch a daemon after losing its own: longer than the whole ready timeout. */
const RECONNECT_MS = 3_000;
/** A launch timeout past the 5 s the client gives a wait request over its `timeoutMs`. */
const LAUNCH_DEADLINE_MS = 6_000;
/** `predict.ts`'s recheck of missing SmolLM weights. */
const WEIGHTS_RECHECK_MS = 5_000;

const realNow = Date.now.bind(Date);
let clockOffsetMs = 0;
let harness: IsolatedDaemon;
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
	clockOffsetMs = 0;
	vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffsetMs);
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await harness.dispose();
});

function connection(): UnitConnection & { closed: boolean } {
	return { client: { connectionId: crypto.randomUUID(), pid: 0, build: "" }, closed: false, send() {} };
}

/** A unit table in this process, so the stepped `Date.now` is its wall clock. */
async function startTable(
	options: { resumed?: boolean; modules?: DaemonModule[]; onLivenessChange?: () => void } = {},
): Promise<UnitTable> {
	const store = DaemonStore.open(path.join(harness.dir, "daemon.db"));
	const table = new UnitTable({
		store,
		modules: options.modules ?? [],
		resumed: options.resumed ?? false,
		leaseGraceMs: LEASE_GRACE_MS,
		onLivenessChange: options.onLivenessChange ?? (() => {}),
	});
	cleanups.push(
		() => store.close(),
		() => table.shutdown(),
	);
	await table.start();
	return table;
}

/** A module whose unit has no idle delay of its own; `stopped` resolves to `performance.now()` at its stop. */
function heldModule(): { module: DaemonModule; stopped: Promise<number> } {
	const stopped = Promise.withResolvers<number>();
	const module: DaemonModule = {
		kind: "held",
		version: 1,
		policy: () => ({ hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" }),
		async open(): Promise<ModuleUnit> {
			const exited = Promise.withResolvers<{ reason?: string }>();
			return {
				label: "held",
				pids: () => [],
				ready: Promise.resolve(),
				busy: () => false,
				attach() {},
				async stop(reason: string) {
					stopped.resolve(performance.now());
					exited.resolve({ reason });
				},
				exited: exited.promise,
			};
		},
	};
	return { module, stopped: stopped.promise };
}

/**
 * An endpoint answering like a daemon whose process `pid` acknowledged `shutdown` but has not exited:
 * the welcome, then `ok` to each request. `shutdownAnswered` resolves once it answered a `shutdown`.
 */
async function lingeringDaemon(pid: number): Promise<{ server: IpcServer; shutdownAnswered: Promise<void> }> {
	await Bun.write(daemonTokenPath(), "token\n");
	const answered = Promise.withResolvers<void>();
	const server = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
		let welcomed = false;
		connection.start(
			line => {
				if (!welcomed) {
					welcomed = true;
					const daemon = { pid, build: "lingering", startedAt: 0 };
					connection.send(JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, daemon, caps: {} }));
					return;
				}
				const request: { id: string; op: string } = JSON.parse(line);
				connection.send(JSON.stringify({ id: request.id, ok: true, result: {} }));
				if (request.op === "shutdown") answered.resolve();
			},
			() => {},
		);
	});
	return { server, shutdownAnswered: answered.promise };
}

const PREDICT_CLIENT: ModuleClient = { connectionId: "clock-step", pid: process.pid, build: "test" };
/**
 * The predict module uses no core services: `spawn` throws, `adoptChild` and
 * `unit` return `undefined`, `changed` does nothing, and `stateDir` is empty.
 */
const PREDICT_CONTEXT: ModuleContext = {
	stateDir: "",
	spawn: () => {
		throw new Error("the predict module spawns nothing");
	},
	adoptChild: () => undefined,
	changed: () => {},
	unit: () => undefined,
};
/** The board's record of the predict unit; `call` reads only its id. */
const PREDICT_SNAPSHOT: UnitSnapshot = {
	id: "clock-step-predict",
	kind: predictModule.kind,
	scope: GLOBAL_SCOPE,
	key: "clock-step-predict",
	label: "clock-step-predict",
	generation: "clock-step-predict-1",
	state: "running",
	pids: [],
	createdAt: 0,
	startedAt: 0,
	restartCount: 0,
	outputBytes: 0,
	leases: 0,
	policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" },
	supervised: true,
};

/** A predict unit over a fresh agent dir with an empty prompt history; its engines keep state under `<agentDir>/predict`. */
async function openPredict(): Promise<{ unit: ModuleUnit; agentDir: string }> {
	// Empty-state engines would otherwise learn this machine's Claude Code / Codex prompts.
	vi.spyOn(foreignHistory, "readForeignPrompts").mockResolvedValue([]);
	const agentDir = await fs.mkdtemp(path.join(harness.dir, "predict-"));
	const history = new Database(path.join(agentDir, "history.db"));
	history.run(
		"CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL DEFAULT 0)",
	);
	history.close();
	const unit = await predictModule.open(PREDICT_CONTEXT, {
		unitId: "clock-step-predict",
		scope: GLOBAL_SCOPE,
		key: textPredictKey(agentDir),
		params: {
			agentDir,
			historyDbPath: path.join(agentDir, "history.db"),
			modelDir: path.join(agentDir, "models", "smollm"),
			stateDirs: {
				ngram: path.join(agentDir, "predict", "ngram"),
				smollm: path.join(agentDir, "predict", "smollm"),
				apple: path.join(agentDir, "predict", "apple"),
			},
		},
		client: PREDICT_CLIENT,
	});
	cleanups.push(() => unit.stop("test done"));
	return { unit, agentDir };
}

/** One `complete` call on `unit` with `method`'s engine; the reply, `{ ok: false }` when the engine is unavailable. */
function complete(unit: ModuleUnit, method: "ngram" | "smollm"): Promise<unknown> {
	return predictModule.call!(
		PREDICT_CONTEXT,
		"complete",
		{ method, before: "please check the ", prefix: "zq" },
		PREDICT_CLIENT,
		{ snapshot: PREDICT_SNAPSHOT, unit },
	);
}

describe("daemon unit table on a stepped wall clock", () => {
	it.each(STEPS)(
		"keeps a dropped lease's unit for the reconnect grace when the wall clock steps %s",
		async (_, stepMs) => {
			const { module, stopped } = heldModule();
			const table = await startTable({ modules: [module] });
			const ref = { kind: module.kind, scope: GLOBAL_SCOPE, key: "k" };
			const [dropped, holder] = [connection(), connection()];
			await table.open(dropped, ref);
			const { lease } = await table.open(holder, ref);

			const droppedAt = performance.now();
			dropped.closed = true;
			table.disconnected(dropped);
			clockOffsetMs += stepMs;
			// The last lease goes while the dropped one's grace runs: the idle timer waits out the rest of it.
			table.release(holder, lease!);

			const limitMs = LEASE_GRACE_MS + LOAD_SLACK_MS;
			const stoppedAt = await withTimeout(stopped, limitMs, `the idle stop still pending after ${limitMs}ms`);
			expect(stoppedAt - droppedAt).toBeGreaterThanOrEqual(LEASE_GRACE_MS - TIMER_SLACK_MS);
		},
	);

	it.each(STEPS)(
		"holds a resumed daemon's idle exit for the lease grace, then lets it go, when the wall clock steps %s",
		async (_, stepMs) => {
			const graceEnded = Promise.withResolvers<boolean>();
			// Once the grace ends the table asks the server to look at its idle exit again.
			const table = await startTable({
				resumed: true,
				onLivenessChange: () => graceEnded.resolve(table.keepsDaemonAlive()),
			});
			clockOffsetMs += stepMs;

			expect(table.keepsDaemonAlive()).toBe(true);
			const limitMs = LEASE_GRACE_MS + LOAD_SLACK_MS;
			const keptAlive = await withTimeout(
				graceEnded.promise,
				limitMs,
				`the end of the grace still pending after ${limitMs}ms`,
			);
			expect(keptAlive).toBe(false);
		},
	);

	it.skipIf(process.platform === "win32")(
		"counts a crash after a short run toward the restart backoff when the wall clock stepped forward over the run",
		async () => {
			const table = await startTable();
			const { unit } = await table.open(connection(), {
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key: "crasher",
				proc: {
					application: "/bin/sh",
					args: ["-c", "read line; exit 3"],
					env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
					cwd: harness.dir,
					pty: false,
				},
				policy: { hold: "persist", restart: "on-failure", survive: "none" },
				lease: false,
			});
			// The wall clock says a minute passed, past the uptime that counts as stable; the process ran for milliseconds.
			clockOffsetMs += STEP_MS;
			await table.send({ op: "send", unit: unit.id, data: "go\n" });
			await until(
				() => (table.list({ op: "list", kind: "proc" }).units[0]?.restartCount ? true : undefined),
				"the crash",
			);

			const { text } = await table.logs({
				op: "logs",
				unit: unit.id,
				lines: 100,
				head: false,
				follow: false,
				timeoutMs: 0,
			});
			const delays = [...text.matchAll(/restarting in (\d+)ms/g)].map(match => Number(match[1]));
			// The base delay (1 s) doubled: the crash counts. A run taken as stable would reset the delay to the base.
			expect(delays).toEqual([2_000]);
		},
	);
});

/**
 * Each wait here lasts 10 s of real time. A forward step alone tells the clocks apart: on the wall
 * clock it ends the wait at the step, half a second in.
 */
describe("daemon start waits on a stepped wall clock", () => {
	it("a re-exec'd daemon waits out the lock handover when the wall clock steps forward", async () => {
		const held = FileLock.tryAcquire(daemonLockPath());
		expect(held.acquired).toBe(true);
		process.env[DAEMON_RESUME_ENV] = "1";
		const startedAt = performance.now();
		// A re-exec'd image finds the lock taken: it retries for the handover, then returns without serving.
		const starting = startDaemonFromEnvironment();
		try {
			await Bun.sleep(STEP_AFTER_MS);
			clockOffsetMs += STEP_MS;
			const limitMs = LOCK_HANDOVER_TIMEOUT_MS + LOAD_SLACK_MS;
			await withTimeout(starting, limitMs, `the lock wait still pending after ${limitMs}ms`);
			expect(performance.now() - startedAt).toBeGreaterThanOrEqual(LOCK_HANDOVER_TIMEOUT_MS - TIMER_SLACK_MS);
		} finally {
			vi.restoreAllMocks();
			await starting;
			held.release();
		}
	});

	it("a client gives up on a daemon that never answers after its start wait when the wall clock steps forward", async () => {
		// Each daemon the client spawns finds the lock taken and exits, so none ever answers.
		const held = FileLock.tryAcquire(daemonLockPath());
		expect(held.acquired).toBe(true);
		const startedAt = performance.now();
		const connecting = daemonClient().then(
			() => "connected",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		try {
			await Bun.sleep(STEP_AFTER_MS);
			clockOffsetMs += STEP_MS;
			const limitMs = START_TIMEOUT_MS + LOAD_SLACK_MS;
			const outcome = await withTimeout(connecting, limitMs, `the start wait still pending after ${limitMs}ms`);
			expect(outcome).toContain("did not answer");
			expect(performance.now() - startedAt).toBeGreaterThanOrEqual(START_TIMEOUT_MS - TIMER_SLACK_MS);
		} finally {
			vi.restoreAllMocks();
			await connecting;
			held.release();
		}
	});

	it("a smoke test's cleanup waits its whole bound for a daemon that answered the shutdown but lingers, when the wall clock steps forward", async () => {
		const cleanup = await isolateDaemonForSmokeTest();
		// Stands for the daemon process: it answered the shutdown but has not exited.
		const lingering = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)"], {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		const daemon = await lingeringDaemon(lingering.pid);
		const cleaning = cleanup();
		try {
			await withTimeout(
				daemon.shutdownAnswered,
				LOAD_SLACK_MS,
				`the shutdown request still pending after ${LOAD_SLACK_MS}ms`,
			);
			const answeredAt = performance.now();
			await Bun.sleep(STEP_AFTER_MS);
			clockOffsetMs += STEP_MS;
			const limitMs = SMOKE_DAEMON_EXIT_MS + LOAD_SLACK_MS;
			await withTimeout(cleaning, limitMs, `the wait for the daemon's exit still pending after ${limitMs}ms`);
			expect(performance.now() - answeredAt).toBeGreaterThanOrEqual(SMOKE_DAEMON_EXIT_MS - TIMER_SLACK_MS);
		} finally {
			vi.restoreAllMocks();
			await cleaning;
			lingering.kill("SIGKILL");
			await lingering.exited;
			await daemon.server.close();
		}
	});
});

/** A session whose services this process starts on the daemon `daemonClient()` reaches. */
async function serviceSession(): Promise<ToolSession> {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-clock-step-"));
	cleanups.push(() => fs.rm(cwd, { recursive: true, force: true }));
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getSessionId: () => "clock-step",
		settings: Settings.isolated({ "launch.enabled": true }),
	};
}

type WaitOp = Extract<DaemonOp, { op: "wait" }>;

/** What {@link watchWaits} saw: when the open's reply came, the last `wait` as it was written, and when it ended. */
interface SeenWaits {
	openRepliedAt?: number;
	written?: WaitOp;
	waitEndedAt?: number;
}

/**
 * Spy on `client.request`, recording each `wait` as it is written, once the client's `prepare` has built it. With
 * `older`, the daemon stands in for one from before `launchTimeoutMs`: the field is left out of each `wait`.
 * `beforeWait` runs before a `wait` is handed to the client.
 */
function watchWaits(
	client: DaemonClient,
	{ older = false, beforeWait }: { older?: boolean; beforeWait?: () => Promise<void> } = {},
): SeenWaits {
	const seen: SeenWaits = {};
	const send = client.request.bind(client);
	vi.spyOn(client, "request").mockImplementation(
		async <O extends DaemonOp>(
			operation: O,
			signal?: AbortSignal,
			prepare?: (operation: O) => O,
		): Promise<DaemonResult<O["op"]>> => {
			if (operation.op !== "wait") {
				const result = await send(operation, signal, prepare);
				if (operation.op === "open") seen.openRepliedAt ??= performance.now();
				return result;
			}
			await beforeWait?.();
			const written = (wait: O): O => {
				const sent: O = older ? { ...wait, launchTimeoutMs: undefined } : wait;
				seen.written = sent as WaitOp;
				return sent;
			};
			const waited = await send(written(operation), signal, prepare && (wait => written(prepare(wait))));
			seen.waitEndedAt = performance.now();
			return waited;
		},
	);
	return seen;
}

/**
 * Make the shared client's next launch of a daemon take `RECONNECT_MS`, longer than the whole ready timeout: a real
 * delay, as the client's start wait and the daemon it starts are real. Only that launch is slow: the client then dials
 * every 50 ms as it does and reaches the daemon once it listens. Slowing every launch check would leave each new
 * daemon with no client for its whole idle-exit grace (3 s), so it could exit just before the next dial.
 */
function slowNextLaunch(): void {
	const claim = daemonLaunch.claimDaemonLaunch;
	let slow = true;
	vi.spyOn(daemonLaunch, "claimDaemonLaunch").mockImplementation(async holdMs => {
		if (slow) {
			slow = false;
			await Bun.sleep(RECONNECT_MS);
		}
		return claim(holdMs);
	});
}

describe.skipIf(process.platform === "win32")("a service's ready wait across clocks", () => {
	it.each([
		["behind", -STEP_MS],
		["ahead of", STEP_MS],
	] as const)(
		"counts the wait from the launch when this process's wall clock is %s the daemon's",
		async (_, offsetMs) => {
			const session = await serviceSession();
			// The daemon this client starts keeps the real wall clock; only this process's is moved.
			const client = await daemonClient();
			harness.track(client.welcome.daemon.pid);
			const seen = watchWaits(client);
			clockOffsetMs += offsetMs;
			const abort = new AbortController();
			cleanups.push(() => abort.abort());

			const startedAt = performance.now();
			const limitMs = READY_TIMEOUT_MS + LOAD_SLACK_MS;
			const started = await withTimeout(
				startService(
					session,
					{
						name: "never-ready",
						command: "exec sleep 30",
						pty: false,
						ready: { log: "^ready$", timeout: READY_TIMEOUT_MS / 1_000 },
					},
					abort.signal,
					// Never fires: it only has the client wait for readiness itself, after the launch.
					new AbortController().signal,
				),
				limitMs,
				`the ready wait still pending after ${limitMs}ms`,
			);
			harness.track(...started.daemon.pids);
			expect(started.readyTimedOut).toBe(true);
			// The client asks the daemon to end the wait at the launch's deadline, and an older daemon to
			// wait what is left of the timeout since the open's reply, on this process's monotonic clock:
			// never the timeout plus the clocks' difference, nor nothing.
			const wait = seen.written;
			expect(wait?.launchTimeoutMs).toBe(READY_TIMEOUT_MS);
			expect(wait?.timeoutMs).toBeGreaterThan(0);
			expect(wait?.timeoutMs).toBeLessThanOrEqual(READY_TIMEOUT_MS);
			expect(performance.now() - startedAt).toBeGreaterThanOrEqual(READY_TIMEOUT_MS - TIMER_SLACK_MS);
		},
	);

	it("ends the wait at the launch's deadline, however late the wait request comes", async () => {
		const table = await startTable();
		const { unit } = await table.open(connection(), {
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: "late-wait",
			proc: {
				application: "/bin/sh",
				args: ["-c", "exec sleep 30"],
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
				cwd: harness.dir,
				pty: false,
				ready: { log: "^ready$", timeoutMs: READY_TIMEOUT_MS },
			},
			policy: { hold: "persist", restart: "no", survive: "none" },
			awaitReady: false,
			lease: false,
		});
		harness.track(...unit.pids);
		// A real delay, as the daemon's timer is real: it stands for the open's reply and the wait request
		// spending longer than the timeout between the processes.
		await Bun.sleep(READY_TIMEOUT_MS + STEP_AFTER_MS);
		const requestedAt = performance.now();
		const waited = await table.wait({
			op: "wait",
			unit: unit.id,
			for: "ready",
			timeoutMs: READY_TIMEOUT_MS,
			launchTimeoutMs: READY_TIMEOUT_MS,
		});
		expect(waited.matched).toBe(false);
		// The deadline passed during the delay: the wait ends at once, not a whole timeout after the request.
		expect(performance.now() - requestedAt).toBeLessThan(READY_TIMEOUT_MS / 2);
	});

	it("has an older daemon end the wait a timeout after the open's reply, however late the wait request comes", async () => {
		const session = await serviceSession();
		const client = await daemonClient();
		harness.track(client.welcome.daemon.pid);
		// A real delay, as the daemon's timer is real: the wait request waits before this process writes it.
		const seen = watchWaits(client, { older: true, beforeWait: () => Bun.sleep(HANDOFF_MS) });
		const abort = new AbortController();
		cleanups.push(() => abort.abort());

		const limitMs = READY_TIMEOUT_MS + HANDOFF_MS + LOAD_SLACK_MS;
		const started = await withTimeout(
			startService(
				session,
				{
					name: "never-ready",
					command: "exec sleep 30",
					pty: false,
					ready: { log: "^ready$", timeout: READY_TIMEOUT_MS / 1_000 },
				},
				abort.signal,
				// Never fires: it only has the client wait for readiness itself, after the launch.
				new AbortController().signal,
			),
			limitMs,
			`the ready wait still pending after ${limitMs}ms`,
		);
		harness.track(...started.daemon.pids);
		expect(started.readyTimedOut).toBe(true);
		// The wait got what was left of the timeout when it was written: it ends a timeout after the open's reply,
		// not a timeout after the late request.
		const { openRepliedAt, waitEndedAt } = seen;
		const lasted = openRepliedAt === undefined || waitEndedAt === undefined ? undefined : waitEndedAt - openRepliedAt;
		expect(lasted).toBeGreaterThanOrEqual(READY_TIMEOUT_MS - TIMER_SLACK_MS);
		expect(lasted).toBeLessThan(READY_TIMEOUT_MS + HANDOFF_MS / 2);
	});

	it("gives an older daemon the whole timeout from the open's reply, after it stops the service the open replaces", async () => {
		const session = await serviceSession();
		const client = await daemonClient();
		harness.track(client.welcome.daemon.pid);
		// The service the start replaces ignores SIGTERM: the daemon's stop waits out its whole grace, then kills it.
		const { unit: replaced } = await client.request({
			op: "open",
			kind: "proc",
			scope: projectScope(await canonicalProjectDir(session.cwd)),
			key: "replaced",
			proc: {
				application: "/bin/sh",
				args: ["-c", "trap '' TERM; echo up; exec sleep 30"],
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
				cwd: session.cwd,
				pty: false,
				ready: { log: "^up$", timeoutMs: LOAD_SLACK_MS },
			},
			policy: { hold: "persist", restart: "no", survive: "none" },
			lease: false,
		});
		harness.track(...replaced.pids);
		const seen = watchWaits(client, { older: true });
		const abort = new AbortController();
		cleanups.push(() => abort.abort());

		const limitMs = REPLACE_TEARDOWN_MS + READY_TIMEOUT_MS + LOAD_SLACK_MS;
		const startedAt = performance.now();
		const started = await withTimeout(
			startService(
				session,
				{
					name: "replaced",
					command: "echo ready; exec sleep 30",
					pty: false,
					ready: { log: "^ready$", timeout: READY_TIMEOUT_MS / 1_000 },
				},
				abort.signal,
				// Never fires: it only has the client wait for readiness itself, after the launch.
				new AbortController().signal,
			),
			limitMs,
			`the ready wait still pending after ${limitMs}ms`,
		);
		harness.track(...started.daemon.pids);
		// The replacement launched only once the stop had waited out its grace.
		expect((seen.openRepliedAt ?? 0) - startedAt).toBeGreaterThanOrEqual(REPLACE_TEARDOWN_MS - TIMER_SLACK_MS);
		// None of the timeout went on the stop: the replacement, just launched, had all of it to be ready.
		expect(started.readyTimedOut).toBe(false);
		expect(started.daemon.readyAt).toBeDefined();
	});

	it("has an older daemon wait what is left of the timeout from the open's reply, after a reconnect before the open that outlasts it", async () => {
		const session = await serviceSession();
		const client = await daemonClient();
		const lost = client.welcome.daemon.pid;
		harness.track(lost);
		slowNextLaunch();
		process.kill(lost, "SIGKILL");
		await until(
			() => ("connected" in client && client.connected === false ? true : undefined),
			"the client to see its daemon gone",
		);
		const seen = watchWaits(client, { older: true });
		const abort = new AbortController();
		cleanups.push(() => abort.abort());

		const limitMs = RECONNECT_MS + READY_TIMEOUT_MS + LOAD_SLACK_MS;
		const started = await withTimeout(
			startService(
				session,
				{
					name: "never-ready",
					command: "exec sleep 30",
					pty: false,
					ready: { log: "^ready$", timeout: READY_TIMEOUT_MS / 1_000 },
				},
				abort.signal,
				// Never fires: it only has the client wait for readiness itself, after the launch.
				new AbortController().signal,
			),
			limitMs,
			`the ready wait still pending after ${limitMs}ms`,
		);
		harness.track(client.welcome.daemon.pid, ...started.daemon.pids);
		expect(client.welcome.daemon.pid).not.toBe(lost);
		expect(started.readyTimedOut).toBe(true);
		// The reconnect came before the open's reply: none of the timeout went on it.
		expect(seen.written?.timeoutMs).toBeGreaterThan(0);
	});

	it("has an older daemon wait what is left of the timeout when the wait is written, after a reconnect between the open's reply and the wait", async () => {
		const session = await serviceSession();
		const client = await daemonClient();
		const lost = client.welcome.daemon.pid;
		harness.track(lost);
		const seen = watchWaits(client, {
			older: true,
			// The link drops after the open's reply, and launching the next daemon takes longer than the whole timeout.
			beforeWait: async () => {
				slowNextLaunch();
				process.kill(lost, "SIGKILL");
				await until(
					() => ("connected" in client && client.connected === false ? true : undefined),
					"the client to see its daemon gone",
				);
			},
		});
		const abort = new AbortController();
		cleanups.push(() => abort.abort());

		const limitMs = RECONNECT_MS + READY_TIMEOUT_MS + LOAD_SLACK_MS;
		const started = await withTimeout(
			startService(
				session,
				{
					name: "never-ready",
					command: "exec sleep 30",
					pty: false,
					ready: { log: "^ready$", timeout: READY_TIMEOUT_MS / 1_000 },
				},
				abort.signal,
				// Never fires: it only has the client wait for readiness itself, after the launch.
				new AbortController().signal,
			),
			limitMs,
			`the ready wait still pending after ${limitMs}ms`,
		);
		harness.track(client.welcome.daemon.pid, ...started.daemon.pids);
		expect(client.welcome.daemon.pid).not.toBe(lost);
		// Written after a reconnect longer than the timeout, the wait has nothing left of it, not the timeout again.
		expect(seen.written?.timeoutMs).toBe(0);
	});

	it("keeps a wait request open until the launch's deadline, past the timeout left for an older daemon", async () => {
		const client = await daemonClient();
		harness.track(client.welcome.daemon.pid);
		const { unit } = await client.request({
			op: "open",
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: "launch-deadline",
			proc: {
				application: "/bin/sh",
				args: ["-c", "exec sleep 30"],
				env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
				cwd: harness.dir,
				pty: false,
				ready: { log: "^ready$", timeoutMs: LAUNCH_DEADLINE_MS },
			},
			policy: { hold: "persist", restart: "no", survive: "none" },
			awaitReady: false,
			lease: false,
		});
		harness.track(...unit.pids);
		const requestedAt = performance.now();
		// Nothing is left for an older daemon; this one ends the wait at the launch's deadline.
		const waited = await client.request({
			op: "wait",
			unit: unit.id,
			for: "ready",
			timeoutMs: 0,
			launchTimeoutMs: LAUNCH_DEADLINE_MS,
		});
		expect(waited.matched).toBe(false);
		expect(performance.now() - requestedAt).toBeGreaterThanOrEqual(LAUNCH_DEADLINE_MS - READY_TIMEOUT_MS);
	});
});

describe("daemon modules on a stepped wall clock", () => {
	it.skipIf(process.platform === "win32")(
		"a language server keeps its startup window when the wall clock stepped forward past it at the spawn",
		async () => {
			const table = await startTable({ modules: [lspModule] });
			// The server's start time comes from the kernel; the wall clock this process reads is past the window.
			clockOffsetMs += LSP_STARTUP_MAX_MS + STEP_MS;
			const { unit } = await table.open(connection(), {
				kind: LSP_MODULE_KIND,
				scope: GLOBAL_SCOPE,
				key: "clock-step",
				params: {
					command: "/bin/sh",
					args: ["-c", "exec sleep 30"],
					cwd: harness.dir,
					spawnEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
				},
			});
			harness.track(...unit.pids);
			// A negative contract: nothing may end the server yet, so a real wait is the only probe.
			const waited = await table.wait({ op: "wait", unit: unit.id, for: "exit", timeoutMs: 1_000 });
			expect(waited.matched).toBe(false);
			expect(waited.unit.exitReason).toBeUndefined();
		},
	);

	it("a mutex that could not reach the daemon waits out its retry hold when the wall clock steps forward", async () => {
		let connects = 0;
		const mutex = new DaemonMutex("clock-step", {
			connect: async () => {
				connects++;
				throw new Error("no daemon");
			},
		});
		// Without a daemon each lock goes ahead without the key.
		(await mutex.lock("k"))();
		// The wall clock says the retry hold (a minute) is over; it really began a moment ago.
		clockOffsetMs += STEP_MS;
		(await mutex.lock("k"))();
		expect(connects).toBe(1);
	});

	it("provider slots that could not reach the daemon wait out their retry hold when the wall clock steps forward", async () => {
		let connects = 0;
		const slots = new DaemonProviderSlots({
			connect: async () => {
				connects++;
				return undefined;
			},
		});
		// Without a daemon each request goes ahead at once.
		(await slots.acquire("provider", 1))();
		clockOffsetMs += STEP_MS;
		(await slots.acquire("provider", 1))();
		expect(connects).toBe(1);
	});

	it.each(STEPS)(
		"predict state changing faster than its debounce is flushed at its max dirty age when the wall clock steps %s",
		async (_, stepMs) => {
			const debounceMs = 500;
			const maxDirtyMs = 1_000;
			const flushed = Promise.withResolvers<number>();
			const cadence = new PersistCadence(debounceMs, maxDirtyMs, () => flushed.resolve(performance.now()));
			const touchedAt = performance.now();
			cadence.touch();
			clockOffsetMs += stepMs;
			// Real timers, as the cadence's own timer is the subject: changes every 50 ms never let the debounce end it.
			const stream = setInterval(() => cadence.touch(), 50);
			cleanups.push(
				() => cadence.cancel(),
				() => clearInterval(stream),
			);
			const limitMs = maxDirtyMs + LOAD_SLACK_MS;
			const flushedAt = await withTimeout(flushed.promise, limitMs, `the flush still pending after ${limitMs}ms`);
			expect(flushedAt - touchedAt).toBeGreaterThanOrEqual(maxDirtyMs - TIMER_SLACK_MS);
		},
	);

	it("a predict engine whose open failed is not opened again before its retry hold, when the wall clock steps forward", async () => {
		const { unit, agentDir } = await openPredict();
		// The engine's state dir cannot be made while a file holds its parent's name.
		const blocker = path.join(agentDir, "predict");
		await Bun.write(blocker, "");
		expect(await complete(unit, "ngram")).toMatchObject({ ok: false });
		await fs.rm(blocker);

		// The wall clock says the retry hold (a minute) is over; it really began a moment ago.
		clockOffsetMs += STEP_MS;
		expect(await complete(unit, "ngram")).toMatchObject({ ok: false });
	});

	it("missing SmolLM weights are looked for again after the recheck delay, not a step early, when the wall clock steps forward", async () => {
		const looks = vi.spyOn(smolLmWeights, "smolLmWeightsReady");
		const { unit } = await openPredict();
		await complete(unit, "smollm");
		expect(looks).toHaveBeenCalledTimes(1);

		clockOffsetMs += STEP_MS;
		await complete(unit, "smollm");
		expect(looks).toHaveBeenCalledTimes(1);
		// A real delay: the recheck delay is the subject. The slack keeps a timer that fires early from passing it.
		await Bun.sleep(WEIGHTS_RECHECK_MS + TIMER_SLACK_MS);
		await complete(unit, "smollm");
		expect(looks).toHaveBeenCalledTimes(2);
	});
});
