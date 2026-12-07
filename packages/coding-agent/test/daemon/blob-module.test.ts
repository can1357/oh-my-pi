/**
 * Contract of the daemon `blob` module (image URL broker) over a real daemon in a private runtime dir.
 * Units use the `direct` exposure: the unit's own HTTP server on loopback, no tunnel binary and no network.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	BLOB_APPEND_METHOD,
	BLOB_BROKER_KIND,
	BLOB_CALL_CHUNK_CHARS,
	BLOB_RENDER_CHANNEL,
	type BlobBrokerWorkerConfig,
	type BlobRenderRequest,
	type BlobUnitParams,
	blobBrokerConfigKey,
	type EnsureBlobResponse,
} from "@oh-my-pi/pi-coding-agent/blob-broker/protocol";
import { canonicalProjectDir, daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { type DaemonClient, type DaemonTunnel, projectScope } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(60_000);

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

let harness: IsolatedDaemon;
let projectDir = "";
/** Stands in for a public base URL: answers the exposure health probe the unit runs at start. */
let publicOrigin: Bun.Server<undefined> | undefined;
const tunnels: DaemonTunnel[] = [];

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
	await fs.mkdir(path.join(harness.dir, "project"));
	projectDir = await canonicalProjectDir(path.join(harness.dir, "project"));
});

afterEach(async () => {
	for (const tunnel of tunnels.splice(0)) tunnel.close();
	publicOrigin?.stop(true);
	publicOrigin = undefined;
	await harness.dispose();
}, IsolatedDaemon.DISPOSE_TIMEOUT_MS);

async function daemon(): Promise<DaemonClient> {
	const client = await daemonClient();
	harness.track(client.welcome.daemon.pid);
	return client;
}

function startPublicOrigin(): string {
	publicOrigin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: request =>
			new Response(null, { status: new URL(request.url).pathname === "/.well-known/omp-blob-health" ? 204 : 404 }),
	});
	return `http://127.0.0.1:${publicOrigin.port}`;
}

function directConfig(overrides: Partial<BlobBrokerWorkerConfig> = {}): BlobBrokerWorkerConfig {
	return { kind: "direct", options: {}, credentials: {}, bindHost: "127.0.0.1", ...overrides };
}

async function openUnit(
	client: DaemonClient,
	config: BlobBrokerWorkerConfig,
	extra: Pick<BlobUnitParams, "renderTimeoutMs"> = {},
): Promise<string> {
	const params: BlobUnitParams = {
		config,
		spawn: { env: { PATH: process.env.PATH ?? "" }, cwd: projectDir },
		...extra,
	};
	const scope = projectScope(projectDir);
	return (await client.open({ kind: BLOB_BROKER_KIND, scope, key: blobBrokerConfigKey(config), params })).unit.id;
}

/** The `blob` call; without `data` or `upload` it probes an already published key. */
function blobCall(
	client: DaemonClient,
	unit: string,
	params: { key: string; data?: string; upload?: string },
): Promise<EnsureBlobResponse> {
	return client.call<EnsureBlobResponse>(BLOB_BROKER_KIND, "blob", { mimeType: "image/png", ...params }, { unit });
}

async function publish(client: DaemonClient, unit: string, key: string, bytes: Uint8Array): Promise<string> {
	const response = await blobCall(client, unit, { key, data: bytes.toBase64() });
	const url = response.publication?.url;
	if (!url) throw new Error(`blob ${key} was not published: ${JSON.stringify(response)}`);
	return url;
}

async function fetchBytes(url: string): Promise<{ status: number; bytes: Uint8Array }> {
	const response = await fetch(url);
	return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()) };
}

/** Session side of a `render` tunnel that records the unit's render requests. */
async function openRenderTunnel(client: DaemonClient, unit: string) {
	const tunnel = await client.attach(unit, BLOB_RENDER_CHANNEL);
	tunnels.push(tunnel);
	const owner = crypto.randomUUID();
	const requests: BlobRenderRequest[] = [];
	const decoder = new TextDecoder();
	let buffered = "";
	tunnel.start(
		chunk => {
			const lines = (buffered + decoder.decode(chunk, { stream: true })).split("\n");
			buffered = lines.pop() ?? "";
			for (const line of lines) if (line.trim()) requests.push(JSON.parse(line) as BlobRenderRequest);
		},
		() => {},
	);
	tunnel.send(`${JSON.stringify({ owner })}\n`);
	return { tunnel, owner, requests };
}

/** Register lazy blob `key` for `owner`, retrying until the unit has read the tunnel's hello. */
function registerLazy(client: DaemonClient, unit: string, key: string, owner: string): Promise<string> {
	return waitFor(async () => {
		try {
			const params = { key, mimeType: "image/png", owner };
			return (await client.call<EnsureBlobResponse>(BLOB_BROKER_KIND, "lazy", params, { unit })).publication?.url;
		} catch (error) {
			if (error instanceof Error && error.message.includes("no render tunnel attached")) return undefined;
			throw error;
		}
	}, `lazy registration of ${key}`);
}

describe("daemon blob module", () => {
	test("units for two configs in one project coexist, each serving one stable URL per key", async () => {
		const client = await daemon();
		const first = await openUnit(client, directConfig({ options: { tag: "a" } }));
		const firstUrl = await publish(client, first, "key-a", PNG);
		const second = await openUnit(client, directConfig({ options: { tag: "b" } }));
		const secondUrl = await publish(client, second, "key-b", PNG.toReversed());

		expect(second).not.toBe(first);
		const { units } = await client.request({ op: "list", scope: projectScope(projectDir), kind: BLOB_BROKER_KIND });
		const ready = units.filter(unit => unit.state === "ready").map(unit => unit.id);
		expect(ready.sort()).toEqual([first, second].sort());
		expect(await fetchBytes(firstUrl)).toEqual({ status: 200, bytes: PNG });
		expect(await fetchBytes(secondUrl)).toEqual({ status: 200, bytes: PNG.toReversed() });
		// Same key → same URL, also for a bytes-less probe; another key gets its own.
		expect(await publish(client, first, "key-a", PNG)).toBe(firstUrl);
		expect((await blobCall(client, first, { key: "key-a" })).publication?.url).toBe(firstUrl);
		expect(await publish(client, first, "other-key", PNG)).not.toBe(firstUrl);
	});

	test("a payload above one call's slice budget uploads through append slices and round-trips byte-identical", async () => {
		const client = await daemon();
		const unit = await openUnit(client, directConfig());
		const bytes = new Uint8Array(3.5 * 1024 * 1024);
		for (let offset = 0; offset < bytes.length; offset += 65_536) {
			crypto.getRandomValues(bytes.subarray(offset, offset + 65_536));
		}
		const data = bytes.toBase64();
		expect(data.length).toBeGreaterThan(BLOB_CALL_CHUNK_CHARS);

		const upload = crypto.randomUUID();
		for (let offset = 0; offset < data.length; offset += BLOB_CALL_CHUNK_CHARS) {
			const slice = data.slice(offset, offset + BLOB_CALL_CHUNK_CHARS);
			await client.call(BLOB_BROKER_KIND, BLOB_APPEND_METHOD, { upload, data: slice }, { unit });
		}
		const response = await blobCall(client, unit, { key: "large", upload });
		const fetched = await fetchBytes(response.publication?.url ?? "");

		expect(fetched.status).toBe(200);
		expect(Buffer.compare(fetched.bytes, bytes)).toBe(0);
	});

	test("a lazy blob renders on fetch through the owner's tunnel, and fails as gone at once when it closes mid-render", async () => {
		const client = await daemon();
		const unit = await openUnit(client, directConfig());
		const render = await openRenderTunnel(client, unit);
		const url = await registerLazy(client, unit, "lazy-ok", render.owner);
		const goneUrl = await registerLazy(client, unit, "lazy-disconnect", render.owner);

		const fetched = fetchBytes(url);
		const request = await waitFor(() => render.requests[0], "render request");
		expect(request.key).toBe("lazy-ok");
		render.tunnel.send(`${JSON.stringify({ id: request.id, mime: "image/png", base64: PNG.toBase64() })}\n`);
		expect(await fetched).toEqual({ status: 200, bytes: PNG });

		// Gone without waiting out the render timeout.
		const started = Date.now();
		const gone = fetchBytes(goneUrl);
		await waitFor(() => render.requests[1], "second render request");
		render.tunnel.close();
		expect((await gone).status).toBe(410);
		expect(Date.now() - started).toBeLessThan(20_000);
	});

	test("a lazy fetch whose owner never answers the render request times out as gone", async () => {
		const client = await daemon();
		const unit = await openUnit(client, directConfig(), { renderTimeoutMs: 1_000 });
		const render = await openRenderTunnel(client, unit);
		const url = await registerLazy(client, unit, "lazy-timeout", render.owner);

		const started = Date.now();
		const fetched = fetchBytes(url);
		await waitFor(() => render.requests[0], "render request");
		expect((await fetched).status).toBe(410);
		expect(Date.now() - started).toBeGreaterThanOrEqual(900);
	});

	test("a stopped unit persists its URL index for its reopening; base URL credentials stay off the board label", async () => {
		const client = await daemon();
		const origin = startPublicOrigin();
		const persistDir = path.join(projectDir, "blob-state");
		await fs.mkdir(persistDir, { recursive: true });
		const config = directConfig({
			publicBaseUrl: origin.replace("//", "//omp-user:s3cret@"),
			persist: {
				blobsDir: path.join(persistDir, "blobs"),
				indexPath: path.join(persistDir, "index.json"),
				savingsPath: path.join(persistDir, "savings.jsonl"),
				ttlMs: 0,
			},
		});
		const first = await openUnit(client, config);
		const { unit: snapshot } = await client.request({ op: "describe", unit: first });
		const { units } = await client.request({ op: "list", kind: BLOB_BROKER_KIND });
		expect(snapshot.label).toContain(origin.slice("http://".length));
		for (const label of [snapshot.label, units.find(candidate => candidate.id === first)?.label ?? ""]) {
			expect(label).not.toContain("s3cret");
			expect(label).not.toContain("omp-user");
		}

		// The reopened unit serves the same URL without the bytes.
		const url = await publish(client, first, "persisted", PNG);
		const stopped = await client.request({ op: "stop", unit: first, timeoutMs: 10_000 });
		expect(["exited", "failed"]).toContain(stopped.unit.state);

		const probe = await blobCall(client, await openUnit(client, config), { key: "persisted" });
		expect(probe).toEqual({ publication: expect.objectContaining({ url }) });
	});
});
