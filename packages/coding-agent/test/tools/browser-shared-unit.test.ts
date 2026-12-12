/**
 * Contract of the project-shared Chromium unit (`tools/browser/shared-daemon.ts`) against the
 * daemon client surface: adopt-or-replace on attach, generation-scoped stops, lease lifetime
 * across dispose and daemon reconnects, and the error a failed start surfaces.
 *
 * The daemon is a stub `DaemonClient` that models the real one's open/stop/lease semantics
 * (find-or-start by identity, `stop` honoring `generation`, connection-bound leases); the CDP
 * probe is spied so no Chromium runs.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as daemonClientModule from "@oh-my-pi/pi-coding-agent/daemon/client";
import type {
	DaemonClient,
	DaemonOp,
	DaemonResult,
	OpenRequest,
	OpenResult,
	UnitScope,
	UnitSnapshot,
} from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import * as attach from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import * as launch from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import {
	ensureSharedBrowser,
	type SharedBrowserEndpoint,
	sharedBrowserDaemonName,
	stopSharedBrowserIfUnreachable,
} from "@oh-my-pi/pi-coding-agent/tools/browser/shared-daemon";
import * as piUtils from "@oh-my-pi/pi-utils";

const NAME = sharedBrowserDaemonName(true);

function snapshot(fields: { key: string; scope: UnitScope; generation: string } & Partial<UnitSnapshot>): UnitSnapshot {
	return {
		id: `unit-${fields.key}`,
		kind: "proc",
		label: fields.key,
		state: "running",
		pids: [4242],
		createdAt: 0,
		startedAt: 0,
		restartCount: 0,
		outputBytes: 0,
		leases: 0,
		policy: { hold: "leases", idleMs: 3_000, onIdle: "stop", restart: "no", survive: "exec" },
		supervised: true,
		...fields,
	};
}

function devtools(port: number): string {
	return `DevTools listening on ws://127.0.0.1:${port}/devtools/browser/${crypto.randomUUID()}`;
}

/** In-memory daemon: one unit per key, leases by id, `stop` scoped to a generation like `units.ts`. */
class StubDaemon implements DaemonClient {
	readonly welcome = { v: 1, daemon: { pid: 1, build: "test", startedAt: 0 }, caps: {} };
	readonly units = new Map<string, UnitSnapshot>();
	readonly opens: OpenRequest[] = [];
	readonly stops: { unit: string; generation?: string }[] = [];
	readonly released: string[] = [];
	/** Lease id -> unit key, for leases the stub currently honors. */
	readonly leases = new Map<string, string>();
	readonly logs = new Map<string, string>();
	describes = 0;
	#reconnect = new Set<() => void>();
	#generation = 0;
	/** What a fresh start produces; default: a running Chrome with no endpoint yet. */
	launch: (request: OpenRequest, generation: string) => Partial<UnitSnapshot> = () => ({});
	/** Observes each open before it is served. */
	beforeOpen: (request: OpenRequest) => void = () => {};

	#find(ref: string | { key: string }): UnitSnapshot {
		const unit =
			typeof ref === "string"
				? [...this.units.values()].find(candidate => candidate.id === ref)
				: this.units.get(ref.key);
		if (!unit) throw new Error(`unknown unit ${JSON.stringify(ref)}`);
		return unit;
	}

	async request<O extends DaemonOp>(request: O): Promise<DaemonResult<O["op"]>> {
		const operation: DaemonOp = request;
		switch (operation.op) {
			case "describe":
				this.describes++;
				return { unit: { ...this.#find(operation.unit) } } as never;
			case "stop": {
				const unit = this.#find(operation.unit);
				this.stops.push({ unit: unit.id, generation: operation.generation });
				if (operation.generation === undefined || operation.generation === unit.generation) {
					unit.state = "exited";
					unit.pids = [];
				}
				return { unit: { ...unit } } as never;
			}
			case "logs": {
				const unit = this.#find(operation.unit);
				return { text: this.logs.get(unit.id) ?? "", terminalOutput: "", cursor: 0, unit } as never;
			}
			default:
				throw new Error(`stub daemon does not serve ${operation.op}`);
		}
	}

	async open(request: OpenRequest): Promise<OpenResult> {
		this.beforeOpen(request);
		this.opens.push(request);
		const current = this.units.get(request.key);
		const live = current && current.state !== "exited" && current.state !== "failed";
		let unit: UnitSnapshot;
		let created = false;
		if (live && !request.replace) {
			unit = current;
		} else {
			if (live) current.state = "exited";
			const generation = `g${++this.#generation}`;
			unit = snapshot({
				key: request.key,
				scope: request.scope,
				generation,
				...this.launch(request, generation),
			});
			this.units.set(request.key, unit);
			created = true;
		}
		let lease: string | undefined;
		if (request.lease !== false) {
			lease = `lease-${crypto.randomUUID()}`;
			this.leases.set(lease, request.key);
		}
		return { unit: { ...unit }, lease, created };
	}

	async release(lease: string): Promise<void> {
		this.released.push(lease);
		this.leases.delete(lease);
	}

	/** A daemon restart: every lease is gone, then reconnect sinks fire. */
	restart(): void {
		this.leases.clear();
		for (const sink of this.#reconnect) sink();
	}

	onReconnect(sink: () => void): () => void {
		this.#reconnect.add(sink);
		return () => this.#reconnect.delete(sink);
	}

	call<T>(): Promise<T> {
		throw new Error("not served");
	}
	attach(): never {
		throw new Error("not served");
	}
	onCompletion(): () => void {
		return () => {};
	}
	onNotify(): () => void {
		return () => {};
	}
	onUnit(): () => void {
		return () => {};
	}
	close(): void {}
}

/** Resolves once the microtask queue drained (a macrotask turn), without a wall-clock delay. */
function drainMicrotasks(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** After the stub's describe resolves, the lease's retake decides within the same microtask chain. */
async function settleRetake(stub: StubDaemon, describesBefore: number): Promise<void> {
	// The retake is fire-and-forget from the reconnect sink; poll for its describe with a deadline.
	for (let turn = 0; stub.describes === describesBefore; turn++) {
		if (turn > 1_000) throw new Error("reconnect never described the unit");
		await drainMicrotasks();
	}
	await drainMicrotasks();
}

let tmp: string;
let projectDir: string;
let runtimeDir: string;
let stub: StubDaemon;
/** CDP ports whose /json/version answers 200. */
let answering: Set<number>;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-shared-unit-"));
	projectDir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "project-")));
	runtimeDir = path.join(tmp, "runtime");
	stub = new StubDaemon();
	answering = new Set();
	spyOn(daemonClientModule, "daemonClient").mockResolvedValue(stub);
	spyOn(piUtils, "getDaemonRuntimeDir").mockReturnValue(runtimeDir);
	spyOn(launch, "resolveSharedBrowserLaunchSpec").mockResolvedValue({
		executablePath: "/opt/fake/chrome",
		args: ["--remote-debugging-port=0"],
	});
	spyOn(attach, "probeCdpStatus").mockImplementation(async url =>
		answering.has(Number(new URL(url).port)) ? 200 : null,
	);
});

afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(tmp, { recursive: true, force: true });
});

function seedLiveUnit(port: number, generation = "g-old"): UnitSnapshot {
	const unit = snapshot({
		key: NAME,
		scope: { kind: "project", dir: projectDir },
		generation,
		readyMatch: devtools(port),
	});
	stub.units.set(NAME, unit);
	return unit;
}

async function attachShared(): Promise<SharedBrowserEndpoint> {
	return ensureSharedBrowser({ projectDir, headless: true });
}

describe("ensureSharedBrowser", () => {
	it("replaces a live Chrome that stops answering CDP exactly once, on a profile cleared of its stale session", async () => {
		// Regression: adopting a wedged Chrome handed every session a dead endpoint; replacing it on
		// the unprepared profile restored the stale session's tabs.
		seedLiveUnit(9101);
		answering.add(9102);
		stub.launch = () => ({ readyMatch: devtools(9102), pids: [5151] });
		const profile = path.join(runtimeDir, `${NAME}.profile`);
		const sessions = path.join(profile, "Default", "Sessions");
		fs.mkdirSync(sessions, { recursive: true });
		fs.writeFileSync(path.join(sessions, "Session_1"), "stale tabs");
		let profileAtReplace: { sessions: boolean; preferences: boolean } | undefined;
		stub.beforeOpen = request => {
			if (request.replace) {
				profileAtReplace = {
					sessions: fs.existsSync(sessions),
					preferences: fs.existsSync(path.join(profile, "Default", "Preferences")),
				};
			}
		};

		const endpoint = await attachShared();

		expect(stub.opens.map(request => request.replace)).toEqual([false, true]);
		expect(stub.stops).toEqual([{ unit: `unit-${NAME}`, generation: "g-old" }]);
		expect(profileAtReplace).toEqual({ sessions: false, preferences: true });
		expect(new URL(endpoint.wsEndpoint).port).toBe("9102");
		expect(endpoint.pid).toBe(5151);
		// The adopted (wedged) lease was dropped; only the replacement's lease is held.
		expect([...stub.leases.keys()]).toHaveLength(1);
		await endpoint.lease.release();
	});

	it("releases the lease and reports Chrome's last output when Chrome never prints its DevTools endpoint", async () => {
		stub.launch = () => ({ readyMatch: undefined, pids: [6161] });
		stub.logs.set(
			`unit-${NAME}`,
			"[0101/000000.1:ERROR:gpu_init.cc] Passthrough is not supported\n\nFATAL: profile locked\n",
		);

		const error = await attachShared().then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain("printed no DevTools endpoint");
		expect(message).toContain(
			"its last output: [0101/000000.1:ERROR:gpu_init.cc] Passthrough is not supported | FATAL: profile locked",
		);
		// No retry storm, no held lease, and the half-started Chrome was stopped.
		expect(stub.opens).toHaveLength(1);
		expect(stub.leases.size).toBe(0);
		expect(stub.released).toHaveLength(1);
		expect(stub.units.get(NAME)?.state).toBe("exited");
	});

	it("waits for a freshly started Chrome whose DevTools endpoint answers late instead of stopping it", async () => {
		// Regression (#21292): Chrome printed `DevTools listening on ws://…` but its first /json/version
		// probe went unanswered; the single probe stopped the healthy Chrome and failed the open.
		stub.launch = () => ({ readyMatch: devtools(9150), pids: [7171] });
		let probes = 0;
		spyOn(attach, "probeCdpStatus").mockImplementation(async () => (++probes >= 3 ? 200 : null));

		const endpoint = await attachShared();

		expect(new URL(endpoint.wsEndpoint).port).toBe("9150");
		expect(stub.opens).toHaveLength(1);
		expect(stub.stops).toEqual([]);
		expect(stub.units.get(NAME)?.state).toBe("running");
		await endpoint.lease.release();
	});

	it("drops the daemon lease when the open is aborted while a fresh Chrome's endpoint stays silent", async () => {
		stub.launch = () => ({ readyMatch: devtools(9170), pids: [9191] });
		const controller = new AbortController();
		spyOn(attach, "probeCdpStatus").mockImplementation(async () => {
			controller.abort();
			return null;
		});

		await expect(ensureSharedBrowser({ projectDir, headless: true, signal: controller.signal })).rejects.toThrow();

		expect(stub.leases.size).toBe(0);
	});

	it("reports that Chrome exited, not that it was silent, when it dies after printing its DevTools endpoint", async () => {
		stub.launch = () => ({ readyMatch: devtools(9160), pids: [8181] });
		spyOn(attach, "probeCdpStatus").mockImplementation(async () => {
			const unit = stub.units.get(NAME);
			if (unit) {
				unit.state = "exited";
				unit.exitCode = 0;
				unit.pids = [];
			}
			return null;
		});

		const error = await attachShared().then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(error).toBeInstanceOf(Error);
		const message = (error as Error).message;
		expect(message).toContain("exited with code 0 after printing its DevTools endpoint");
		expect(message).not.toContain("did not answer");
		// Nothing left to stop: the exit was Chrome's own.
		expect(stub.stops).toEqual([]);
	});

	it("drops the daemon lease once when the handle is disposed, and a later reconnect does not retake it", async () => {
		seedLiveUnit(9201);
		answering.add(9201);
		const endpoint = await attachShared();
		expect(stub.leases.size).toBe(1);

		await endpoint.lease.release();
		await endpoint.lease.release();

		expect(stub.released).toHaveLength(1);
		expect(stub.leases.size).toBe(0);
		const opens = stub.opens.length;
		stub.restart();
		await drainMicrotasks();
		expect(stub.opens).toHaveLength(opens);
	});

	describe.skipIf(process.platform === "win32")("when a Chrome outside the daemon holds the profile", () => {
		// An omp 18 broker's Chrome keeps running on the same profile across an upgrade, and the
		// daemon adopts nothing it did not start: the new Chrome exits 21 on the profile's lock.
		const CHROME_OUTPUT =
			"Failed to create /profile/SingletonLock: File exists (17)\nFailed to create a ProcessSingleton for your profile directory.";
		let profile: string;
		let holder: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined;

		beforeEach(() => {
			profile = path.join(runtimeDir, `${NAME}.profile`);
			fs.mkdirSync(profile, { recursive: true });
			stub.launch = () => ({ state: "failed", exitCode: 21, pids: [], readyMatch: undefined });
			stub.logs.set(`unit-${NAME}`, CHROME_OUTPUT);
		});

		afterEach(async () => {
			holder?.kill();
			await holder?.exited;
			holder = undefined;
		});

		/**
		 * Starts a live Chromium-named process and locks the profile for it, as Chrome does. Resolves to its
		 * executable and pid.
		 */
		async function holdProfile(): Promise<{ browser: string; pid: number }> {
			const browser = path.join(tmp, "chromium");
			fs.symlinkSync(process.execPath, browser);
			const child = Bun.spawn(
				[
					browser,
					"--eval",
					'process.stdout.write("ready\\n"); await Bun.stdin.text()',
					`--user-data-dir=${profile}`,
				],
				{ stdin: "pipe", stdout: "pipe", stderr: "ignore" },
			);
			holder = child;
			const readiness = child.stdout.getReader();
			await readiness.read();
			readiness.releaseLock();
			fs.symlinkSync(`${os.hostname()}-${child.pid}`, path.join(profile, "SingletonLock"));
			return { browser, pid: child.pid };
		}

		async function attachError(): Promise<Error> {
			const error = await attachShared().then(
				() => undefined,
				(err: unknown) => err,
			);
			expect(error).toBeInstanceOf(Error);
			return error as Error;
		}

		it("names the live process holding the profile instead of Chrome's ProcessSingleton output", async () => {
			const { browser, pid } = await holdProfile();

			const { message } = await attachError();

			expect(message).toContain(`held by ${browser} (pid ${pid})`);
			expect(message).not.toContain("ProcessSingleton");
			expect(stub.leases.size).toBe(0);
		});

		it("keeps the existing error when the daemon refuses the start", async () => {
			// A daemon that refused the start may still run its own Chrome on the profile.
			await holdProfile();
			stub.beforeOpen = () => {
				throw new Error("daemon connection reset");
			};

			const { message } = await attachError();

			expect(message).toContain("daemon connection reset");
			expect(message).not.toContain("held by");
		});
	});
});

it.each(["same", "different", "exited"])("handles daemon reconnect when the browser generation is %s", async state => {
	const unit = seedLiveUnit(9301, "g-before");
	answering.add(9301);
	const endpoint = await attachShared();
	if (state === "different") seedLiveUnit(9302, "g-after");
	if (state === "exited") unit.state = "exited";
	const describes = stub.describes;
	stub.restart();
	await settleRetake(stub, describes);

	if (state !== "same") {
		expect(stub.opens).toHaveLength(1);
		expect(stub.leases.size).toBe(0);
		await endpoint.lease.release();
		expect(stub.released).toEqual([]);
		return;
	}
	expect(stub.opens).toHaveLength(2);
	expect(stub.opens.at(-1)).toMatchObject({ key: NAME, replace: false, awaitReady: false, lease: true });
	const retaken = [...stub.leases.keys()];
	expect(retaken).toHaveLength(1);
	await endpoint.lease.release();
	expect(stub.released).toEqual(retaken);
});

it.each([false, true])("stops a silent endpoint only if its generation is unchanged (replaced: %p)", async replaced => {
	seedLiveUnit(9601, "g-wedged");
	let probes = 0;
	const stopped = await stopSharedBrowserIfUnreachable(
		{ projectDir, daemonName: NAME },
		{
			client: stub,
			probe: async () => {
				if (++probes === 2 && replaced) seedLiveUnit(9602, "g-fresh");
				return false;
			},
		},
	);
	expect(stopped).toBe(!replaced);
	expect(probes).toBe(2);
	expect(stub.stops).toEqual([{ unit: `unit-${NAME}`, generation: "g-wedged" }]);
	if (replaced) expect(stub.units.get(NAME)).toMatchObject({ generation: "g-fresh", state: "running" });
});
