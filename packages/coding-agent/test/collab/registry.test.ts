import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as crypto from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	COLLAB_REGISTRY_VERSION,
	type CollabHostPublication,
	type CollabHostRegistrySource,
	type CollabHostSnapshot,
	listCollabHosts,
	publishCollabHost,
	resolveCollabHostLink,
} from "@oh-my-pi/pi-coding-agent/collab/registry";
import { IpcConnection, IpcServer, ipcEndpoint } from "@oh-my-pi/pi-natives";

const cleanupDirs: string[] = [];
const openPublications: CollabHostPublication[] = [];
const openServers: { server: IpcServer; connections: Set<IpcConnection> }[] = [];

afterEach(async () => {
	for (const pub of openPublications.splice(0)) await pub.close().catch(() => {});
	for (const { server, connections } of openServers.splice(0)) {
		// Hung fixture connections must not outlive the test.
		for (const connection of connections) connection.destroy();
		await server.close();
	}
	for (const dir of cleanupDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-collab-registry-"));
	cleanupDirs.push(dir);
	return dir;
}

interface Fixture {
	snapshot: CollabHostSnapshot;
	roomKey: string;
	writeToken: string;
	controlUrl: string;
	viewUrl: string;
}

const hex = (bytes: number) => crypto.randomBytes(bytes).toString("hex");

function makeFixture(over: Partial<CollabHostSnapshot> = {}): Fixture {
	const roomKey = `ROOMKEY-${hex(6)}`;
	const writeToken = `WRITETOKEN-${hex(6)}`;
	return {
		snapshot: {
			instanceId: hex(8),
			generation: 1,
			sessionId: `sess-${hex(4)}`,
			sessionName: "Fixture Session",
			cwd: "/tmp/fixture-cwd",
			pid: process.pid,
			model: { provider: "test", id: "fixture-model" },
			startedAt: 1_700_000_000_000,
			participants: 3,
			relayConnected: true,
			inputRequired: false,
			busy: false,
			access: "control",
			...over,
		},
		roomKey,
		writeToken,
		controlUrl: `https://collab.example/control/#room=${roomKey}&k=${writeToken}`,
		viewUrl: `https://collab.example/view/#room=${roomKey}`,
	};
}

function sourceFor(f: Fixture): CollabHostRegistrySource {
	return {
		snapshot: () => f.snapshot,
		link: access => (access === "view" ? f.viewUrl : f.snapshot.access === "control" ? f.controlUrl : null),
	};
}

async function publish(dir: string, f: Fixture, source = sourceFor(f)): Promise<CollabHostPublication> {
	const pub = await publishCollabHost(source, { dir, instanceId: f.snapshot.instanceId });
	openPublications.push(pub);
	return pub;
}

/** Sends one JSON request line authenticated with the sole metadata file's token (unless overridden). */
async function rawRequest(dir: string, pub: CollabHostPublication, request: object): Promise<unknown> {
	const names = (await fs.readdir(dir)).filter(n => n.endsWith(".json"));
	expect(names).toHaveLength(1);
	const { token } = await Bun.file(path.join(dir, names[0]!)).json();
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const connection = await IpcConnection.connect(pub.endpoint, { framing: "lines" });
	connection.start(
		line => {
			resolve(line);
			connection.destroy();
		},
		reason => reject(new Error(`connection closed before a response: ${reason ?? "EOF"}`)),
	);
	connection.send(JSON.stringify({ v: COLLAB_REGISTRY_VERSION, token, ...request }));
	return JSON.parse(await promise);
}

const ok = (url: string) => ({ ok: true, v: COLLAB_REGISTRY_VERSION, url });
const refused = (error: string) => ({ ok: false, v: COLLAB_REGISTRY_VERSION, error });

async function writeMetadata(dir: string, name: string, meta: Record<string, unknown>): Promise<void> {
	await Bun.write(
		path.join(dir, name),
		JSON.stringify({
			instanceId: hex(8),
			version: COLLAB_REGISTRY_VERSION,
			createdAt: Date.now(),
			token: hex(16),
			...meta,
		}),
	);
}

function auxEndpoint(dir: string, label: string): string {
	return ipcEndpoint(dir, `${label}-${hex(4)}`);
}

/** A real PID whose process has already exited. */
const freshDeadPid = () => Bun.spawnSync([process.execPath, "-e", ""]).pid;

const realConnect = IpcConnection.connect.bind(IpcConnection);

describe("collab registry", () => {
	it("lists metadata without capabilities and resolves only the requested access by instance ID", async () => {
		const dir = await tempDir();
		const f = makeFixture();
		await publish(dir, f);

		const hosts = await listCollabHosts({ dir });
		expect(hosts.map(host => host.instanceId)).toEqual([f.snapshot.instanceId]);
		expect(hosts[0]).not.toHaveProperty("url");
		expect(JSON.stringify(hosts)).not.toContain(f.roomKey);
		for (const access of ["control", "view"] as const) {
			expect(await resolveCollabHostLink(f.snapshot.instanceId, access, { dir })).toEqual({
				instanceId: f.snapshot.instanceId,
				generation: 1,
				access,
				url: access === "control" ? f.controlUrl : f.viewUrl,
			});
		}
	});

	it("serves link requests on the wire per access, generation, and bearer", async () => {
		const dir = await tempDir();
		const f = makeFixture();
		const pub = await publish(dir, f);
		const link = { op: "link", access: "control", generation: 1 };

		expect(await rawRequest(dir, pub, link)).toEqual(ok(f.controlUrl));
		// The view answer is exactly the view URL: never the control capability.
		expect(await rawRequest(dir, pub, { ...link, access: "view" })).toEqual(ok(f.viewUrl));
		expect(await rawRequest(dir, pub, { ...link, access: "write" })).toEqual(refused("invalid_access"));
		expect(await rawRequest(dir, pub, {})).toEqual(refused("invalid_operation"));
		expect(await rawRequest(dir, pub, { op: "unknown" })).toEqual(refused("invalid_operation"));
		for (const op of [{ op: "snapshot" }, link]) {
			expect(await rawRequest(dir, pub, { ...op, token: "not-the-real-token" })).toEqual(
				refused("authentication_failed"),
			);
		}
		// A listed generation is stale once the room rotates; the successor's URL is not returned.
		f.snapshot.generation++;
		expect(await rawRequest(dir, pub, link)).toEqual(refused("stale_generation"));
	});

	it("refuses control access to a view-only host through resolution and the wire", async () => {
		const dir = await tempDir();
		const f = makeFixture({ access: "view" });
		const pub = await publish(dir, f);

		await expect(resolveCollabHostLink(f.snapshot.instanceId, "control", { dir })).rejects.toMatchObject({
			name: "CollabLinkError",
			code: "access_unavailable",
		});
		expect(await rawRequest(dir, pub, { op: "link", access: "control", generation: 1 })).toEqual(
			refused("access_unavailable"),
		);
		expect(await resolveCollabHostLink(f.snapshot.instanceId, "view", { dir })).toMatchObject({ url: f.viewUrl });
	});

	it("surfaces stale_generation when the host rotates between resolution's snapshot and link requests", async () => {
		const dir = await tempDir();
		const f = makeFixture();
		let rotate = false;
		await publish(dir, f, {
			...sourceFor(f),
			snapshot: () => {
				const snapshot = { ...f.snapshot };
				if (rotate) {
					f.snapshot.generation++;
					rotate = false;
				}
				return snapshot;
			},
		});
		await listCollabHosts({ dir });
		rotate = true;
		await expect(resolveCollabHostLink(f.snapshot.instanceId, "control", { dir })).rejects.toMatchObject({
			code: "stale_generation",
		});
	});

	// The listing inside resolution answers from generation 1; before the link request connects the room
	// rotates to its own endpoint. The caller must re-list, never be told control is unavailable.
	it.each([
		["the same access", "control"],
		["a view-only generation upgraded to control", "view"],
	] as const)("surfaces stale_generation when the room rotated to a new endpoint from %s", async (_, access) => {
		const dir = await tempDir();
		const pub = await publish(dir, makeFixture({ instanceId: "rotating", access }));
		const second = makeFixture({ instanceId: "rotating", generation: 2 });
		let connections = 0;
		const connect = spyOn(IpcConnection, "connect").mockImplementation(async (endpoint, options) => {
			if (++connections === 2) {
				await pub.close();
				await publish(dir, second);
			}
			return realConnect(endpoint, options);
		});
		try {
			await expect(resolveCollabHostLink("rotating", "control", { dir })).rejects.toMatchObject({
				code: "stale_generation",
			});
		} finally {
			connect.mockRestore();
		}
		expect(await listCollabHosts({ dir })).toMatchObject([{ instanceId: "rotating", generation: 2 }]);
		expect(await resolveCollabHostLink("rotating", "control", { dir })).toMatchObject({
			generation: 2,
			url: second.controlUrl,
		});
	});

	it("keeps a host with an oversized session name or cwd listable by bounding snapshot fields on the wire", async () => {
		const dir = await tempDir();
		// Each alone would push the snapshot JSON past the 64 KiB response cap.
		await publish(dir, makeFixture({ sessionName: "n".repeat(100_000), cwd: `/deep/${"d".repeat(100_000)}` }));
		expect(await listCollabHosts({ dir })).toMatchObject([
			{ sessionName: "n".repeat(1024), cwd: `/deep/${"d".repeat(1024 - "/deep/".length)}` },
		]);
	});

	it("resolves selectors by instance ID first, then a unique PID, else ambiguous or not_found", async () => {
		const dir = await tempDir();
		const first = makeFixture({ instanceId: "99999999" });
		await publish(dir, first);
		expect(await resolveCollabHostLink(String(process.pid), "control", { dir })).toMatchObject({
			url: first.controlUrl,
		});
		// An exact numeric instance ID wins over a matching PID.
		await publish(dir, makeFixture({ instanceId: "numeric-pid", pid: 99_999_999 }));
		expect(await resolveCollabHostLink("99999999", "control", { dir })).toMatchObject({ instanceId: "99999999" });

		await publish(dir, makeFixture({ instanceId: "pid-second" }));
		await expect(resolveCollabHostLink(String(process.pid), "control", { dir })).rejects.toMatchObject({
			name: "CollabLinkError",
			code: "ambiguous",
		});
		await expect(resolveCollabHostLink("missing-host", "control", { dir })).rejects.toMatchObject({
			code: "not_found",
		});
	});

	it("lists a host that omits busy as unknown and drops one that reports garbage", async () => {
		const dir = await tempDir();
		// An omp older than the `busy` field: same protocol version, one key short.
		const older = makeFixture({ sessionId: "older-host" });
		const { busy: _busy, ...withoutBusy } = older.snapshot;
		await publish(dir, older, { snapshot: () => withoutBusy as CollabHostSnapshot, link: () => null });
		await publish(dir, makeFixture({ sessionId: "broken-host", busy: "yes" as unknown as boolean }));
		expect((await listCollabHosts({ dir })).map(host => [host.sessionId, host.busy])).toEqual([["older-host", null]]);
	});

	it("lists a host that omits backgroundJobs without a count and drops one that reports a bad count", async () => {
		const dir = await tempDir();
		// An omp older than the `backgroundJobs` field: same protocol version, the key is simply absent.
		await publish(dir, makeFixture({ sessionId: "older-host" }));
		await publish(dir, makeFixture({ sessionId: "broken-host", backgroundJobs: -1 }));
		const [host, ...rest] = await listCollabHosts({ dir });
		expect(rest).toEqual([]);
		expect(host?.sessionId).toBe("older-host");
		expect(host).not.toHaveProperty("backgroundJobs");
	});

	it("keeps a legacy host's unclassified input distinct from no input", async () => {
		const dir = await tempDir();
		await publish(dir, makeFixture({ inputRequired: true }));
		const [host] = await listCollabHosts({ dir });
		expect(host?.inputRequired).toBe(true);
		expect(host).not.toHaveProperty("inputKind");
	});

	it("lists a host waiting on an unrecognized input kind without exposing the kind", async () => {
		const dir = await tempDir();
		// @ts-expect-error A newer host can publish a kind this client does not know.
		const f = makeFixture({ inputRequired: true, inputKind: "elicitation" });
		await publish(dir, f);
		const [host] = await listCollabHosts({ dir });
		expect(host).toMatchObject({ instanceId: f.snapshot.instanceId, inputRequired: true });
		expect(host).not.toHaveProperty("inputKind");
	});

	it("keeps both URLs and room secrets off disk even after resolving links", async () => {
		const dir = await tempDir();
		const f = makeFixture();
		await publish(dir, f);
		await resolveCollabHostLink(f.snapshot.instanceId, "control", { dir });
		await resolveCollabHostLink(f.snapshot.instanceId, "view", { dir });

		const files = (await fs.readdir(dir, { recursive: true, withFileTypes: true }))
			.filter(entry => entry.isFile())
			.map(entry => path.join(entry.parentPath, entry.name));
		expect(files.filter(file => file.endsWith(".json"))).toHaveLength(1);
		for (const file of files) {
			const content = await Bun.file(file).text();
			for (const secret of [f.controlUrl, f.viewUrl, f.roomKey, f.writeToken]) expect(content).not.toContain(secret);
		}
	});

	it("sorts hosts by startedAt, pid, then instanceId regardless of publication order", async () => {
		const dir = await tempDir();
		for (const [instanceId, startedAt, pid] of [
			["high-pid", 1000, 50],
			["tie-bravo", 1000, 30],
			["early-host", 900, 99],
			["tie-alpha", 1000, 30],
		] as const) {
			await publish(dir, makeFixture({ instanceId, startedAt, pid }));
		}
		expect((await listCollabHosts({ dir })).map(h => h.instanceId)).toEqual([
			"early-host",
			"tie-alpha",
			"tie-bravo",
			"high-pid",
		]);
	});

	it("lists healthy hosts, prunes malformed or dead entries, and preserves live incompatible or timed-out entries", async () => {
		const dir = await tempDir();
		await publish(dir, makeFixture({ sessionId: "healthy" }));
		await Bun.write(path.join(dir, "garbage.json"), "{not json");
		await writeMetadata(dir, "version-mismatch.json", {
			version: 99,
			pid: freshDeadPid(),
			endpoint: auxEndpoint(dir, "v"),
		});
		await writeMetadata(dir, "live-version-mismatch.json", {
			version: 99,
			pid: process.pid,
			endpoint: auxEndpoint(dir, "lv"),
		});
		await writeMetadata(dir, "stale.json", { pid: freshDeadPid(), endpoint: auxEndpoint(dir, "stale") });
		// A live PID whose endpoint is gone: endpoint death is authoritative over a reused PID.
		await writeMetadata(dir, "reused-pid.json", { pid: process.pid, endpoint: auxEndpoint(dir, "reused") });

		const endpoint = auxEndpoint(dir, "unresponsive");
		const connections = new Set<IpcConnection>();
		const server = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
			connections.add(connection);
			// Accept and read requests, but never answer.
			connection.start(
				() => {},
				() => connections.delete(connection),
			);
		});
		openServers.push({ server, connections });
		await writeMetadata(dir, "unresponsive.json", { pid: process.pid, endpoint });

		expect((await listCollabHosts({ dir, timeoutMs: 250 })).map(h => h.sessionId)).toEqual(["healthy"]);
		const remaining = await fs.readdir(dir);
		for (const pruned of ["garbage.json", "version-mismatch.json", "stale.json", "reused-pid.json"]) {
			expect(remaining).not.toContain(pruned);
		}
		expect(remaining).toContain("live-version-mismatch.json");
		expect(remaining).toContain("unresponsive.json");
	});

	it("skips a transient connection error without pruning a host that becomes reachable again", async () => {
		const dir = await tempDir();
		const f = makeFixture();
		await publish(dir, f);
		const connect = spyOn(IpcConnection, "connect").mockRejectedValue(
			Object.assign(new Error("file limit"), { code: "EMFILE" }),
		);
		try {
			expect(await listCollabHosts({ dir })).toEqual([]);
		} finally {
			connect.mockRestore();
		}
		expect(await resolveCollabHostLink(f.snapshot.instanceId, "control", { dir })).toMatchObject({
			url: f.controlUrl,
		});
	});

	it("cannot duplicate a genuine host using a forged token and does not prune its live endpoint", async () => {
		const dir = await tempDir();
		const f = makeFixture({ sessionId: "genuine" });
		const pub = await publish(dir, f);
		await writeMetadata(dir, "forged.json", { pid: process.pid, endpoint: pub.endpoint });

		expect((await listCollabHosts({ dir })).map(host => host.instanceId)).toEqual([f.snapshot.instanceId]);
		expect(await Bun.file(path.join(dir, "forged.json")).exists()).toBe(true);
	});

	it("does not prune a successor room that republished under the same instance between stale-entry validation and removal", async () => {
		const dir = await tempDir();
		await writeMetadata(dir, "rotating-host.json", {
			instanceId: "rotating-host",
			pid: process.pid,
			endpoint: ipcEndpoint(dir, "rotating-host"),
		});
		// Before the stale entry's first unlink lands, the successor publishes under the same instance.
		const successor = makeFixture({ instanceId: "rotating-host", sessionId: "generation-2" });
		const realRm = nodeFs.promises.rm;
		let republished: Promise<CollabHostPublication> | undefined;
		const rm = spyOn(nodeFs.promises, "rm").mockImplementation(async (target, options) => {
			republished ??= publish(dir, successor);
			await republished;
			return realRm(target, options);
		});
		let hosts: CollabHostSnapshot[];
		try {
			hosts = await listCollabHosts({ dir });
		} finally {
			rm.mockRestore();
		}
		expect(republished).toBeDefined();
		expect(hosts).toEqual([]);
		expect(await fs.readdir(dir)).not.toContain("rotating-host.json");
		expect(await listCollabHosts({ dir })).toMatchObject([
			{ instanceId: "rotating-host", sessionId: "generation-2" },
		]);
		expect(await resolveCollabHostLink("rotating-host", "control", { dir })).toMatchObject({
			url: successor.controlUrl,
		});
	});

	it("leaves no artifacts behind when the metadata write fails, and the instance can publish again", async () => {
		const dir = await tempDir();
		const f = makeFixture();
		const realOpen = nodeFs.promises.open;
		const open = spyOn(nodeFs.promises, "open").mockImplementation(async (...args: Parameters<typeof realOpen>) => {
			const handle = await realOpen(...args);
			// The exclusive create succeeded; the write then hits a full disk.
			handle.writeFile = () =>
				Promise.reject(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }));
			return handle;
		});
		try {
			await expect(publish(dir, f)).rejects.toMatchObject({ code: "ENOSPC" });
		} finally {
			open.mockRestore();
		}
		expect(await fs.readdir(dir)).toEqual([]);
		await publish(dir, f);
		expect(await listCollabHosts({ dir })).toMatchObject([{ instanceId: f.snapshot.instanceId }]);
	});

	it("removes metadata and socket and disappears from listings after close", async () => {
		const dir = await tempDir();
		const pub = await publish(dir, makeFixture());
		expect(await listCollabHosts({ dir })).toHaveLength(1);
		await pub.close();
		expect(await listCollabHosts({ dir })).toEqual([]);
		expect((await fs.readdir(dir)).filter(n => n.endsWith(".json"))).toEqual([]);
		if (process.platform !== "win32") await expect(fs.stat(pub.endpoint)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.skipIf(process.platform === "win32")(
		"creates an owner-only directory, metadata file, and socket, tightening a pre-existing 0755 directory",
		async () => {
			for (const dir of [path.join(await tempDir(), "r"), await tempDir()]) {
				await fs.mkdir(dir, { recursive: true });
				await fs.chmod(dir, 0o755);
				const pub = await publish(dir, makeFixture());
				const [metaName] = (await fs.readdir(dir)).filter(n => n.endsWith(".json"));
				expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
				expect((await fs.stat(path.join(dir, metaName!))).mode & 0o777).toBe(0o600);
				expect((await fs.stat(pub.endpoint)).mode & 0o777).toBe(0o600);
			}
		},
	);

	it("refuses a symlinked registry directory instead of listing or pruning through it", async () => {
		// Listing prunes malformed `*.json`: a planted symlink must not turn that into deletion elsewhere.
		const target = await tempDir();
		const bystander = path.join(target, "important.json");
		await Bun.write(bystander, "{not registry metadata");
		const link = path.join(await tempDir(), "collab-hosts");
		await fs.symlink(target, link, process.platform === "win32" ? "junction" : "dir");
		const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
		try {
			// Exercise the Windows branch on Unix CI too; native Windows uses a junction.
			for (const platform of new Set([process.platform, "win32"])) {
				Object.defineProperty(process, "platform", { configurable: true, value: platform });
				await expect(listCollabHosts({ dir: link })).rejects.toThrow();
				expect(await Bun.file(bystander).text()).toBe("{not registry metadata");
				await expect(publishCollabHost(sourceFor(makeFixture()), { dir: link })).rejects.toThrow(/symlink/);
				expect(await fs.readdir(target)).toEqual(["important.json"]);
			}
		} finally {
			Object.defineProperty(process, "platform", descriptor);
		}
	});

	it.skipIf(process.platform === "win32")(
		"publishes, lists, and links a host whose canonical socket path overflows sun_path",
		async () => {
			// The endpoint relocates natively; listers find it through the metadata's recorded endpoint.
			const dir = path.join(await tempDir(), "n".repeat(60), "m".repeat(60), "collab-hosts");
			await fs.mkdir(dir, { recursive: true, mode: 0o700 });
			const f = makeFixture({ instanceId: "deep-config-root" });
			const pub = await publish(dir, f);

			const [metaName] = (await fs.readdir(dir)).filter(n => n.endsWith(".json"));
			expect(pub.endpoint).toBe(ipcEndpoint(dir, path.basename(metaName!, ".json")));
			expect(pub.endpoint.startsWith(dir + path.sep)).toBe(false);
			expect((await fs.stat(pub.endpoint)).mode & 0o777).toBe(0o600);
			expect(await resolveCollabHostLink("deep-config-root", "control", { dir })).toMatchObject({
				url: f.controlUrl,
			});

			await pub.close();
			await expect(fs.stat(pub.endpoint)).rejects.toMatchObject({ code: "ENOENT" });
			await expect(fs.stat(`${pub.endpoint}.bind.lock`)).rejects.toMatchObject({ code: "ENOENT" });
			expect(await listCollabHosts({ dir })).toEqual([]);
		},
	);
});
