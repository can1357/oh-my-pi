import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AuthBrokerStartupRetry,
	openAuthCredentialStore,
	readAuthBrokerSnapshotCache,
	SNAPSHOT_CACHE_REVALIDATION_TIMEOUT_MS,
	type SnapshotResponse,
	writeAuthBrokerSnapshotCache,
} from "@oh-my-pi/pi-ai/auth-broker";
import { AuthBrokerError } from "@oh-my-pi/pi-ai/error";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { removeWithRetries, setInteractiveHost } from "@oh-my-pi/pi-utils";
import { flush } from "./helpers/fake-clock";
import { rejectionOf } from "./helpers/rejection";
import { saveEnv, startTestBroker } from "./helpers/t-coding-agen-41";

const ENV_KEYS = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_SNAPSHOT_CACHE",
	"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
] as const;
const PROVIDER = "unit-auth-broker-cache";
const TOKEN = "coding-agent-cache-token";

type FetchInput = string | URL | Request;

/** Typed like the global so `DiscoverAuthStorageOptions.fetch` accepts it without touching `globalThis.fetch`. */
function fakeFetch(handler: (input: FetchInput, init?: RequestInit) => Promise<Response>): typeof fetch {
	return Object.assign(handler, { preconnect: fetch.preconnect });
}

/** Rejects with the signal's reason once it aborts, like a stalled proxy that never answers. */
function stallUntilAbort(signal: AbortSignal | null | undefined): Promise<Response> {
	const { promise, reject } = Promise.withResolvers<Response>();
	if (signal?.aborted) reject(signal.reason);
	else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
	return promise;
}

function makeSnapshot(urlTime: number, apiKey = "cached-api-key"): SnapshotResponse {
	return {
		generation: 11,
		generatedAt: urlTime,
		serverNowMs: urlTime,
		refresher: {
			enabled: false,
			intervalMs: 60_000,
			skewMs: 300_000,
			nextSweepInMs: Number.MAX_SAFE_INTEGER,
		},
		credentials: [
			{
				id: 1,
				provider: PROVIDER,
				credential: { type: "api_key", key: apiKey },
				identityKey: null,
				rotatesInMs: null,
			},
		],
	};
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error("waitUntil timeout");
		await Bun.sleep(10);
	}
}

/** Points discovery at the broker `url`; a `cachePath` enables the encrypted snapshot cache with a 1h TTL. */
function brokerEnv(url: string, cachePath?: string): void {
	process.env.OMP_AUTH_BROKER_URL = url;
	process.env.OMP_AUTH_BROKER_TOKEN = TOKEN;
	if (cachePath) process.env.OMP_AUTH_BROKER_SNAPSHOT_CACHE = cachePath;
	process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = cachePath ? "3600000" : "0";
}

/** A live broker serving one API key for PROVIDER. */
const startBroker = (dir: string) =>
	startTestBroker(path.join(dir, "broker.db"), TOKEN, store => store.saveApiKey(PROVIDER, "broker-api-key"));

describe("discoverAuthStorage auth-broker snapshot cache", () => {
	let tempDir = "";
	let restoreEnv: () => void;

	beforeEach(async () => {
		restoreEnv = saveEnv(ENV_KEYS);
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "coding-agent-auth-broker-cache-"));
	});

	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		restoreEnv();
		await removeWithRetries(tempDir);
	});

	test.each([
		["the broker is down", false],
		["revalidation returns a server error", true],
	])("boots from a fresh encrypted cache when %s", async (_label, serving) => {
		const cachePath = path.join(tempDir, "snapshot.enc");
		using server = Bun.serve({ port: 0, fetch: () => new Response("temporarily unavailable", { status: 503 }) });
		const url = serving ? server.url.toString() : "http://127.0.0.1:1";
		brokerEnv(url, cachePath);
		await writeAuthBrokerSnapshotCache({ path: cachePath, token: TOKEN, url, snapshot: makeSnapshot(Date.now()) });
		const storage = await discoverAuthStorage(tempDir);
		try {
			expect(await storage.keys.get(PROVIDER)).toBe("cached-api-key");
		} finally {
			storage.close();
		}
	});

	test("seeds the encrypted cache after an initial broker fetch", async () => {
		const cachePath = path.join(tempDir, "snapshot.enc");
		await using broker = await startBroker(tempDir);
		brokerEnv(broker.url, cachePath);
		const storage = await discoverAuthStorage(tempDir);
		try {
			expect(await storage.keys.get(PROVIDER)).toBe("broker-api-key");
			const cachedEntry = async () => {
				const cached = await readAuthBrokerSnapshotCache({
					path: cachePath,
					token: TOKEN,
					url: broker.url,
					ttlMs: 3_600_000,
				});
				return cached?.credentials.find(candidate => candidate.provider === PROVIDER);
			};
			await waitUntil(async () => (await cachedEntry()) !== undefined);
			expect((await cachedEntry())?.credential).toEqual({ type: "api_key", key: "broker-api-key" });
		} finally {
			storage.close();
		}
	});

	// A TCP proxy in front of the broker sends a raw reply to the first connection
	// (the startup snapshot request), as during a restart, and pipes later ones through.
	test.each([
		{
			name: "answers 503",
			firstReply: "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 10\r\nConnection: close\r\n\r\nrestarting",
			status: 503,
		},
		{
			name: "drops the connection mid-body",
			firstReply: 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"generation":',
			status: undefined,
		},
	])("retries the initial snapshot when the broker $name, reporting the retry", async ({ firstReply, status }) => {
		await using broker = await startBroker(tempDir);
		const brokerPort = Number(new URL(broker.url).port);
		let connections = 0;
		const proxy = Bun.listen<{ first: boolean; upstream?: Promise<Bun.Socket> }>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				open(client) {
					client.data = { first: ++connections === 1 };
					if (client.data.first) return;
					client.data.upstream = Bun.connect({
						hostname: "127.0.0.1",
						port: brokerPort,
						socket: {
							data: (_upstream, chunk) => {
								client.write(chunk);
							},
							close: () => {
								client.end();
							},
						},
					});
				},
				async data(client, chunk) {
					if (client.data.first) client.end(firstReply);
					else (await client.data.upstream)?.write(chunk);
				},
				async close(client) {
					(await client.data.upstream)?.end();
				},
			},
		});
		const proxyUrl = `http://127.0.0.1:${proxy.port}/`;
		brokerEnv(proxyUrl);
		const retries: AuthBrokerStartupRetry[] = [];
		const storage = await discoverAuthStorage(tempDir, { onBrokerRetry: retry => retries.push(retry) });
		try {
			expect(await storage.keys.get(PROVIDER)).toBe("broker-api-key");
			expect(retries).toMatchObject([{ url: proxyUrl, error: { status }, delayMs: 500, budgetMs: 30_000 }]);
		} finally {
			storage.close();
			proxy.stop(true);
		}
	});

	test("fails at once on a rejected token, and on any failure when switching brokers at runtime", async () => {
		let status = 401;
		let requests = 0;
		using server = Bun.serve({
			port: 0,
			fetch: () => {
				requests += 1;
				return new Response("refused", { status });
			},
		});
		brokerEnv(server.url.toString());
		expect(await rejectionOf(discoverAuthStorage(tempDir))).toMatchObject({ status: 401 });
		expect(requests).toBe(1);
		status = 503;
		requests = 0;
		const switched = openAuthCredentialStore({ brokerConfig: { url: server.url.toString(), token: TOKEN } });
		expect(await rejectionOf(switched)).toMatchObject({ status: 503 });
		expect(requests).toBe(1);
	});

	// A restarting broker answers 503; a later answer the retry cannot fix (401) ends startup.
	test.each([
		{ interactive: true, requests: 1, notice: false },
		{ interactive: false, requests: 2, notice: true },
	])(
		"retries only outside interactive omp (interactive: $interactive)",
		async ({ interactive, requests, notice }) => {
			let served = 0;
			using server = Bun.serve({
				port: 0,
				fetch: () => new Response("unavailable", { status: ++served === 1 ? 503 : 401 }),
			});
			brokerEnv(server.url.toString());
			const previous = setInteractiveHost(interactive);
			let stderr = "";
			vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
				stderr += String(chunk);
				return true;
			});
			try {
				await expect(discoverAuthStorage(tempDir)).rejects.toBeInstanceOf(AuthBrokerError);
			} finally {
				vi.restoreAllMocks();
				setInteractiveHost(previous);
			}
			expect(served).toBe(requests);
			expect(stderr.includes("Waiting for auth broker")).toBe(notice);
		},
		15_000,
	);

	test("fails startup once the broker stays unreachable for the whole retry budget", async () => {
		// The broker accepts connections and never answers. Each startup fetch makes two attempts, each cut by the
		// client's 10 s request timeout (`DEFAULT_TIMEOUT_MS`/`DEFAULT_MAX_RETRIES` in packages/ai/src/auth-broker/client.ts),
		// so startup retries once within its 30 s budget, whose deadline then cancels the third request in flight.
		// Fake time moves only in fixed steps, each after the event it waits for.
		const hang = Promise.withResolvers<Response>();
		const requests = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
		const unseen = [...requests];
		const server = Bun.serve({
			port: 0,
			fetch: () => {
				unseen.shift()?.resolve();
				return hang.promise;
			},
		});
		// The client takes the global `fetch` when startup makes it; each call's signal is the one the deadline aborts.
		const fetched = vi.spyOn(globalThis, "fetch");
		vi.useFakeTimers();
		try {
			brokerEnv(server.url.toString());
			const retries: AuthBrokerStartupRetry[] = [];
			const retried = Promise.withResolvers<void>();
			const discovered = discoverAuthStorage(tempDir, {
				onBrokerRetry: retry => {
					retries.push(retry);
					retried.resolve();
				},
			});
			let settled = false;
			const outcome = rejectionOf(discovered).finally(() => {
				settled = true;
			});
			// Waits for an event only running startup makes; if startup ends first, fails saying so.
			const before = <T>(event: Promise<T>, what: string) =>
				Promise.race([
					event,
					outcome.then(error => {
						throw new Error(`startup ended before ${what}: ${error}`);
					}),
				]);
			await before(requests[0].promise, "the first request");
			// At 10 s the request timeout cuts the first attempt, and the client makes its second.
			vi.advanceTimersByTime(10_000);
			await before(requests[1].promise, "the second request");
			// At 20 s it cuts that one too: startup reports one retry and waits 500 ms.
			vi.advanceTimersByTime(10_000);
			await before(retried.promise, "the retry");
			expect(retries).toMatchObject([{ delayMs: 500, budgetMs: 30_000 }]);
			// No third request before 500 ms. Exactly one turn: where `scheduler.wait` runs on real time, the check
			// must come before it can fire.
			vi.advanceTimersByTime(499);
			await flush(1);
			expect(fetched).toHaveBeenCalledTimes(2);
			vi.advanceTimersByTime(1);
			await before(requests[2].promise, "the third request");
			const third = fetched.mock.calls.at(-1)?.[1]?.signal;
			expect(fetched).toHaveBeenCalledTimes(3);
			// 1 ms short of 30 s, the third request is still in flight.
			vi.advanceTimersByTime(9_499);
			await flush(1);
			expect(third?.aborted).toBe(false);
			expect(settled).toBe(false);
			// At 30 s the deadline cancels it; giving up is not reported as one more retry.
			vi.advanceTimersByTime(1);
			expect(third?.aborted).toBe(true);
			expect(await outcome).toBeInstanceOf(AuthBrokerError);
			expect(retries).toHaveLength(1);
			expect(fetched).toHaveBeenCalledTimes(3);
		} finally {
			// A check that fails before 30 s leaves startup retrying: fire its budget before real timers return.
			vi.advanceTimersByTime(30_000);
			hang.resolve(new Response(null, { status: 503 }));
			server.stop(true);
		}
	});

	test("rejects a fresh cache when the broker rejects its bearer token", async () => {
		const cachePath = path.join(tempDir, "snapshot.enc");
		using server = Bun.serve({
			port: 0,
			fetch: () => new Response("unauthorized", { status: 401 }),
		});
		const url = server.url.toString();
		brokerEnv(url, cachePath);
		await writeAuthBrokerSnapshotCache({
			path: cachePath,
			token: TOKEN,
			url,
			snapshot: makeSnapshot(Date.now()),
		});

		await expect(discoverAuthStorage(tempDir)).rejects.toMatchObject({ status: 401, kind: "unauthorized", url });
	});

	test("prefers a reachable broker snapshot over a fresh cached snapshot", async () => {
		const cachePath = path.join(tempDir, "snapshot.enc");
		await using broker = await startBroker(tempDir);
		brokerEnv(broker.url, cachePath);
		await writeAuthBrokerSnapshotCache({
			path: cachePath,
			token: TOKEN,
			url: broker.url,
			snapshot: makeSnapshot(Date.now()),
		});

		const storage = await discoverAuthStorage(tempDir);
		try {
			expect(await storage.keys.get(PROVIDER)).toBe("broker-api-key");
		} finally {
			storage.close();
		}
	});

	test("uses the proxy-aware client transport for cached-broker reachability", async () => {
		const cachePath = path.join(tempDir, "snapshot.enc");
		const brokerUrl = "https://broker.proxy-only.invalid";
		const requests: string[] = [];
		const transport = fakeFetch(async input => {
			const requestedUrl = input instanceof Request ? input.url : String(input);
			requests.push(requestedUrl);
			const pathname = new URL(requestedUrl).pathname;
			if (pathname === "/v1/healthz") return Response.json({ ok: true });
			if (pathname === "/v1/snapshot") return Response.json(makeSnapshot(Date.now(), "broker-api-key"));
			return new Response("not found", { status: 404 });
		});

		brokerEnv(brokerUrl, cachePath);
		await writeAuthBrokerSnapshotCache({
			path: cachePath,
			token: TOKEN,
			url: brokerUrl,
			snapshot: makeSnapshot(Date.now()),
		});

		const storage = await discoverAuthStorage(tempDir, { fetch: transport });
		try {
			expect(await storage.keys.get(PROVIDER)).toBe("broker-api-key");
			expect(requests.slice(0, 2)).toEqual([`${brokerUrl}/v1/healthz`, `${brokerUrl}/v1/snapshot`]);
		} finally {
			storage.close();
		}
	});

	test("revalidation defaults to a 500 ms startup budget", () => {
		expect(SNAPSHOT_CACHE_REVALIDATION_TIMEOUT_MS).toBe(500);
	});

	test("healthz and the snapshot fetch share one revalidation deadline", async () => {
		const cachePath = path.join(tempDir, "snapshot.enc");
		const brokerUrl = "https://broker.stalled-snapshot.invalid";
		// No clock: the test owns the deadline and releases each request itself.
		const deadline = new AbortController();
		const budgetExhausted = new Error("revalidation budget exhausted");
		const healthzRequested = Promise.withResolvers<AbortSignal | null | undefined>();
		const healthzRelease = Promise.withResolvers<void>();
		const snapshotRequested = Promise.withResolvers<AbortSignal | null | undefined>();
		const snapshotSettled = Promise.withResolvers<unknown>();
		const transport = fakeFetch(async (input, init) => {
			const requestedUrl = input instanceof Request ? input.url : String(input);
			const pathname = new URL(requestedUrl).pathname;
			if (pathname === "/v1/healthz") {
				healthzRequested.resolve(init?.signal);
				await healthzRelease.promise;
				return Response.json({ ok: true });
			}
			// The store's background `/v1/snapshot/stream` also lands here and
			// stalls until close; only the startup `/v1/snapshot` is observed.
			if (pathname !== "/v1/snapshot") return stallUntilAbort(init?.signal);
			snapshotRequested.resolve(init?.signal);
			try {
				return await stallUntilAbort(init?.signal);
			} catch (reason) {
				snapshotSettled.resolve(reason);
				throw reason;
			}
		});

		brokerEnv(brokerUrl, cachePath);
		await writeAuthBrokerSnapshotCache({
			path: cachePath,
			token: TOKEN,
			url: brokerUrl,
			snapshot: makeSnapshot(Date.now()),
		});

		const discovery = discoverAuthStorage(tempDir, { fetch: transport, revalidationSignal: deadline.signal });
		const healthzSignal = await healthzRequested.promise;
		healthzRelease.resolve();
		const snapshotSignal = await snapshotRequested.promise;
		expect(snapshotSignal?.aborted).toBeFalse();

		// Exhausting the one injected deadline after healthz already answered
		// must cut the in-flight snapshot off with that same reason; a fresh
		// per-request budget would leave it stalled on the client's timeout.
		deadline.abort(budgetExhausted);
		const settledReason = await snapshotSettled.promise;
		const storage = await discovery;
		try {
			expect(settledReason).toBe(budgetExhausted);
			expect(healthzSignal?.aborted).toBeTrue();
			expect(healthzSignal?.reason).toBe(budgetExhausted);
			expect(await storage.keys.get(PROVIDER)).toBe("cached-api-key");
		} finally {
			storage.close();
		}
	});
});
