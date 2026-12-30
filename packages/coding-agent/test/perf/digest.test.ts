import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { closeDaemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { ModuleClient, ModuleContext } from "@oh-my-pi/pi-coding-agent/daemon/module";
import { PERF_KIND, PERF_PING_METHOD, perfModule, pingPerfDaemon } from "@oh-my-pi/pi-coding-agent/daemon/modules/perf";
import { daemonEndpoint } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import { DAEMON_PROTOCOL_VERSION } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { DaemonStore } from "@oh-my-pi/pi-coding-agent/daemon/store";
import { type UnitConnection, UnitTable } from "@oh-my-pi/pi-coding-agent/daemon/units";
import { aggregatePerfDir } from "@oh-my-pi/pi-coding-agent/perf/aggregate";
import { perfPushTarget, sendPerfDigest } from "@oh-my-pi/pi-coding-agent/perf/digest";
import type { PerfWindow } from "@oh-my-pi/pi-coding-agent/perf/protocol";
import { loadPerfReport } from "@oh-my-pi/pi-coding-agent/perf/report";
import { cfgDevPerfPushEndpoint } from "@oh-my-pi/pi-coding-agent/perf/settings";
import { walPath } from "@oh-my-pi/pi-coding-agent/perf/wal";
import { IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "../fixtures/daemon-harness";

const NOW = Date.UTC(2026, 11, 9, 13);
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const TOKEN = "digest-token-not-for-logs";

const APP = "render (…/tui/src/node.ts:20)";
const USER = "buildAcmeInvoice (…/acme-billing/src/invoice.ts:7)";

function window(at: number, extra: Partial<PerfWindow> = {}): PerfWindow {
	return {
		v: 1,
		pid: 1,
		thread: "main",
		build: "1.2.3",
		at,
		wallMs: 10_000,
		busyMs: 2_000,
		stacks: { [`${APP};stringify`]: 900_000 },
		stalls: [],
		app: [APP, "stringify"],
		...extra,
	};
}

let dir: string;
let server: Bun.Server<undefined>;
let requests: { headers: Headers; body: Record<string, unknown> }[];
let status: number;
/** Requests that followed a redirect. */
let redirected: number;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-perf-digest-"));
	requests = [];
	status = 202;
	redirected = 0;
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			if (new URL(request.url).pathname === "/elsewhere") {
				redirected++;
				return new Response(null, { status: 202 });
			}
			requests.push({ headers: request.headers, body: (await request.json()) as Record<string, unknown> });
			return new Response(null, { status, headers: status < 400 ? { location: "/elsewhere" } : {} });
		},
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await perfModule.dispose?.();
	await server.stop(true);
	await fs.rm(dir, { recursive: true, force: true });
});

async function record(...windows: PerfWindow[]): Promise<void> {
	await Bun.write(walPath(dir, 1, NOW), windows.map(entry => `${JSON.stringify(entry)}\n`).join(""));
	await aggregatePerfDir(dir, NOW);
}

function send(now: number, endpoint = `http://127.0.0.1:${server.port}/intake`): Promise<void> {
	return sendPerfDigest(dir, { endpoint, token: TOKEN }, { signal: new AbortController().signal, now });
}

describe("sendPerfDigest", () => {
	it("posts the samples of the last two UTC days in the receiver's format", async () => {
		await record(window(NOW - 60 * HOUR_MS), window(NOW - 20 * HOUR_MS), window(NOW - HOUR_MS, { build: "1.2.4" }));
		await send(NOW);

		expect(requests).toHaveLength(1);
		const { headers, body } = requests[0]!;
		expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
		expect(headers.get("content-type")).toBe("application/json");
		expect(body).toEqual({
			v: 1,
			id: expect.stringMatching(/^[0-9a-f]{32}$/),
			app: "omp",
			build: expect.any(String),
			target: `${process.platform}-${process.arch}`,
			since: (NOW - 20 * HOUR_MS) / 1000,
			until: (NOW - HOUR_MS) / 1000 + 10,
			report: expect.stringContaining(APP),
		});
		expect(body.report).toContain("1.2.3, 1.2.4");
	});

	it("leaves out frames that are not omp's own, which the local report keeps", async () => {
		const stacks = { [`${APP};${USER};AcmeCustomer;stringify`]: 700_000, "evalCell;parse": 600_000 };
		const stalls = [{ at: NOW, ms: 700, cause: USER, stack: `${APP};${USER};stringify` }];
		await record(window(NOW, { stacks, stalls }));
		await send(NOW);

		const report = requests[0]!.body.report as string;
		expect(report).not.toMatch(/acme|evalCell/i);
		// The time under the user's code still counts for the omp frame that called it.
		expect(report).toContain(`| ${APP} | (other code) | main | 700ms |`);
		expect(report).toMatch(/\| main \| 700ms \| \(other code\) \|/);
		expect(JSON.stringify(loadPerfReport(dir, 1, NOW))).toContain("buildAcmeInvoice");
	});

	it("holds the digest back while no sampled window has said which frames are omp's, then sends it", async () => {
		await record(window(NOW, { app: undefined }));
		await send(NOW);
		expect(requests).toHaveLength(0);

		await record(window(NOW + MINUTE_MS));
		await send(NOW + 15 * MINUTE_MS);
		expect(requests).toHaveLength(1);
		expect(requests[0]!.body.report).toContain(APP);
	});

	it("sends once per 12 hours however many senders race, and only after new samples", async () => {
		await record(window(NOW));
		await Promise.all([send(NOW), send(NOW + 1), send(NOW - 1)]);
		expect(requests).toHaveLength(1);

		await send(NOW + 13 * HOUR_MS);
		expect(requests).toHaveLength(1);

		await record(window(NOW + HOUR_MS));
		await send(NOW + 11 * HOUR_MS);
		expect(requests).toHaveLength(1);
		await send(NOW + 12 * HOUR_MS);
		expect(requests).toHaveLength(2);
		expect(requests[1]!.body.id).not.toBe(requests[0]!.body.id);
	});

	it("retries an unavailable receiver after 15 minutes with the same id", async () => {
		await record(window(NOW));
		status = 503;
		await send(NOW);
		await send(NOW + 14 * MINUTE_MS);
		expect(requests).toHaveLength(1);

		status = 429;
		await send(NOW + 15 * MINUTE_MS);
		status = 202;
		await send(NOW + 30 * MINUTE_MS);
		await send(NOW + 60 * MINUTE_MS);
		expect(requests).toHaveLength(3);
		expect(new Set(requests.map(request => request.body.id)).size).toBe(1);
	});

	it.each([401, 404, 413, 422, 307])("gives up on a %d until the next 12 hours", async refused => {
		await record(window(NOW));
		status = refused;
		await send(NOW);
		await record(window(NOW + MINUTE_MS));
		await send(NOW + HOUR_MS);
		expect(requests).toHaveLength(1);
		expect(redirected).toBe(0);
		await send(NOW + 12 * HOUR_MS);
		expect(requests).toHaveLength(2);
	});

	it("sends again after the clock was set back", async () => {
		await record(window(NOW));
		await send(NOW);
		const earlier = NOW - 5 * 24 * HOUR_MS;
		await record(window(earlier));
		await send(earlier);
		expect(requests).toHaveLength(2);
	});

	it("logs a failure once, without the token or the endpoint's userinfo", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		await record(window(NOW));
		const { port } = server;
		await server.stop(true);
		await send(NOW, `http://operator:hunter2@127.0.0.1:${port}/intake`);
		expect(warn).toHaveBeenCalledTimes(1);
		const logged = JSON.stringify(warn.mock.calls);
		expect(logged).toContain(`http://127.0.0.1:${port}/intake`);
		expect(logged).not.toMatch(new RegExp(`${TOKEN}|operator|hunter2`));
	});
});

describe("perf daemon module", () => {
	const context = {} as ModuleContext;
	const client: ModuleClient = { connectionId: "c", pid: 1, build: "test" };

	it("sends a due digest on a ping that names a target, and nothing on one that does not", async () => {
		const arrived = Promise.withResolvers<void>();
		server.reload({
			async fetch(request) {
				requests.push({ headers: request.headers, body: (await request.json()) as Record<string, unknown> });
				arrived.resolve();
				return new Response(null, { status: 202 });
			},
		});
		await Bun.write(walPath(dir, 1, NOW), `${JSON.stringify(window(Date.now()))}\n`);
		await aggregatePerfDir(dir);

		await perfModule.call!(context, PERF_PING_METHOD, { dir }, client, undefined);
		// Waits for whatever the ping started.
		await perfModule.dispose!();
		expect(requests).toHaveLength(0);

		const push = { endpoint: `http://127.0.0.1:${server.port}/intake`, token: TOKEN };
		const params = { dir, push };
		await Promise.all([
			perfModule.call!(context, PERF_PING_METHOD, params, client, undefined),
			perfModule.call!(context, PERF_PING_METHOD, params, client, undefined),
		]);
		await arrived.promise;
		await perfModule.dispose!();
		expect(requests).toHaveLength(1);
	});
});

async function servePerfDaemon(
	caps: Record<string, number>,
	onCall: (params: unknown) => Promise<unknown> | unknown,
): Promise<{ calls: unknown[]; close(): Promise<void> }> {
	const calls: unknown[] = [];
	const connections = new Set<IpcConnection>();
	const ipc = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
		connections.add(connection);
		let welcomed = false;
		connection.start(
			line => {
				if (!welcomed) {
					welcomed = true;
					connection.send(
						JSON.stringify({
							v: DAEMON_PROTOCOL_VERSION,
							daemon: { pid: process.pid, build: "0.0.1+1", startedAt: 1 },
							caps,
						}),
					);
					return;
				}
				const request = JSON.parse(line) as {
					id: string;
					op: string;
					module?: string;
					method?: string;
					params?: unknown;
				};
				if (request.op === "upgrade") {
					connection.send(JSON.stringify({ id: request.id, ok: true, result: { reexec: false, reason: "busy" } }));
					return;
				}
				if (request.op !== "call" || request.module !== PERF_KIND || request.method !== PERF_PING_METHOD) {
					connection.send(JSON.stringify({ id: request.id, ok: false, error: `unexpected op: ${request.op}` }));
					return;
				}
				calls.push(request.params);
				void Promise.resolve()
					.then(() => onCall(request.params))
					.then(
						result => connection.send(JSON.stringify({ id: request.id, ok: true, result })),
						error => connection.send(JSON.stringify({ id: request.id, ok: false, error: String(error) })),
					);
			},
			() => connections.delete(connection),
		);
	});
	return {
		calls,
		async close() {
			await closeDaemonClient();
			for (const connection of connections) connection.destroy();
			await ipc.close();
		},
	};
}

describe("pingPerfDaemon", () => {
	it("sends only dir to a strict v1 daemon even when a push target is configured", async () => {
		const harness = await IsolatedDaemon.create();
		const registered: string[] = [];
		const daemon = await servePerfDaemon({ [PERF_KIND]: 1 }, params => {
			if (
				typeof params !== "object" ||
				params === null ||
				Array.isArray(params) ||
				Object.keys(params).length !== 1 ||
				typeof (params as { dir?: unknown }).dir !== "string" ||
				(params as { dir: string }).dir.length === 0
			) {
				throw new Error(`unexpected v1 ping params: ${JSON.stringify(params)}`);
			}
			registered.push((params as { dir: string }).dir);
			return {};
		});
		try {
			const push = { endpoint: `http://127.0.0.1:${server.port}/intake`, token: TOKEN };
			await pingPerfDaemon(dir, push);
			expect(daemon.calls).toEqual([{ dir }]);
			expect(registered).toEqual([dir]);
			expect(requests).toHaveLength(0);
		} finally {
			await daemon.close();
			await harness.dispose();
		}
	});

	it("keeps caps.perf at 1 for v1 clients and sends push only when configured to the current daemon", async () => {
		const harness = await IsolatedDaemon.create();
		const store = DaemonStore.open(path.join(harness.dir, "daemon.db"));
		const table = new UnitTable({
			store,
			modules: [perfModule],
			resumed: false,
			leaseGraceMs: 1_000,
			onLivenessChange() {},
		});
		await table.start();
		const connection: UnitConnection = {
			client: { connectionId: "c", pid: 1, build: "test" },
			closed: false,
			send() {},
		};
		const caps = table.caps();
		const daemon = await servePerfDaemon(
			caps,
			async params =>
				(await table.call(connection, { op: "call", module: PERF_KIND, method: PERF_PING_METHOD, params })).result,
		);
		try {
			expect(caps[PERF_KIND]).toBe(1);

			const arrived = Promise.withResolvers<void>();
			server.reload({
				async fetch(request) {
					requests.push({ headers: request.headers, body: (await request.json()) as Record<string, unknown> });
					arrived.resolve();
					return new Response(null, { status: 202 });
				},
			});
			await Bun.write(walPath(dir, 1, NOW), `${JSON.stringify(window(Date.now()))}\n`);
			await aggregatePerfDir(dir);

			await pingPerfDaemon(dir);
			await perfModule.dispose!();
			expect(daemon.calls).toEqual([{ dir }]);
			expect(requests).toHaveLength(0);

			const push = { endpoint: `http://127.0.0.1:${server.port}/intake`, token: TOKEN };
			await pingPerfDaemon(dir, push);
			await arrived.promise;
			await perfModule.dispose!();
			expect(daemon.calls).toEqual([{ dir }, { dir, push }]);
			expect(requests).toHaveLength(1);
		} finally {
			await daemon.close();
			await table.shutdown();
			store.close();
			await harness.dispose();
		}
	});

	it.each<[Record<string, number>, boolean]>([
		[{}, false],
		[{ [PERF_KIND]: 2 }, false],
		[{ [PERF_KIND]: 2, "perf.push": 1 }, false],
		[{ [PERF_KIND]: 1, "perf.push": 2 }, true],
	])("handles caps %j without sending an unsupported ping or push field", async (caps, expectsDirPing) => {
		const harness = await IsolatedDaemon.create();
		const daemon = await servePerfDaemon(caps, () => ({}));
		try {
			const push = { endpoint: `http://127.0.0.1:${server.port}/intake`, token: TOKEN };
			await pingPerfDaemon(dir, push);
			expect(daemon.calls).toEqual(expectsDirPing ? [{ dir }] : []);
		} finally {
			await daemon.close();
			await harness.dispose();
		}
	});
});
describe("perfPushTarget", () => {
	const endpoint = "https://example.com/intake/owner/repo";

	it("needs both the endpoint and the token", () => {
		const target = (overrides: Record<string, unknown>) => perfPushTarget(Settings.isolated(overrides));
		expect(target({ "dev.perfPush.endpoint": endpoint })).toBeUndefined();
		expect(target({ "dev.perfPush.token": TOKEN })).toBeUndefined();
		expect(target({ "dev.perfPush.endpoint": " ", "dev.perfPush.token": TOKEN })).toBeUndefined();
		expect(target({ "dev.perfPush.endpoint": endpoint, "dev.perfPush.token": TOKEN })).toEqual({
			endpoint,
			token: TOKEN,
		});
	});

	it("does not let a project's config choose where the user's token goes", async () => {
		const agentDir = path.join(dir, "agent");
		const cwd = path.join(dir, "project");
		await Bun.write(path.join(agentDir, "config.yml"), `dev:\n  perfPush:\n    token: ${TOKEN}\n`);
		await Bun.write(
			path.join(cwd, ".omp", "config.yml"),
			"dev:\n  perfPush:\n    endpoint: https://example.com/other\n",
		);
		const settings = await Settings.loadReadOnly({ agentDir, cwd });
		expect(cfgDevPerfPushEndpoint.get(settings)).toBe("https://example.com/other");
		expect(perfPushTarget(settings)).toBeUndefined();
	});
});
