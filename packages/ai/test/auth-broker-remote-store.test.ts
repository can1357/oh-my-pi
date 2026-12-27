import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	type AuthBrokerClient,
	type DiscoverAuthStorageOptions,
	discoverAuthStorage,
	type FetchSnapshotOptions,
	type FetchSnapshotResult,
	RemoteAuthCredentialStore,
	type RemoteAuthCredentialStoreOptions,
	type SnapshotResponse,
} from "@oh-my-pi/pi-ai/auth-broker";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { decodeKiroCredential } from "@oh-my-pi/pi-catalog/wire/kiro";
import { removeWithRetries } from "../../utils/src/temp";
import { withEnv } from "./helpers";
import {
	BROKER_TOKEN,
	type BrokerFixture,
	fetchSnapshotOk,
	isolateAnthropicEnv,
	mintOAuthCredential,
	startBrokerFixture,
	waitUntil,
} from "./helpers/tai9";

const AUTH_BROKER_MODULE = path.resolve(import.meta.dir, "../src/auth-broker/index.ts");
const PROXY_404 = { body: "404 page not found\n", contentType: "text/plain" };
const OBSERVED_ENTRY = {
	provider: "anthropic",
	model: "claude-x",
	requests: 1,
	inputTokens: 1,
	outputTokens: 1,
	cacheReadTokens: 0,
	cacheWriteTokens: 0,
	costUsd: 0,
};

const providersOf = (snapshot: { credentials: Array<{ provider: string }> }) =>
	snapshot.credentials.map(entry => entry.provider).sort();
const hasProvider = (store: RemoteAuthCredentialStore, provider: string) =>
	store.snapshot.credentials.some(entry => entry.provider === provider);

/** Reverse proxy to `target` that answers `answer404(path)` as a 404 whenever it returns one. */
function startBrokerProxy(
	target: string,
	answer404: (pathname: string) => { body: string; contentType: string } | undefined,
): { url: string; hits(pathname: string): number; stop(): void } {
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			requests.push(url.pathname);
			const notFound = answer404(url.pathname);
			if (notFound) {
				return new Response(notFound.body, { status: 404, headers: { "Content-Type": notFound.contentType } });
			}
			return fetch(`${target}${url.pathname}${url.search}`, {
				method: req.method,
				headers: req.headers,
				body: req.method === "GET" ? undefined : await req.arrayBuffer(),
			});
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}`,
		hits: pathname => requests.filter(seen => seen === pathname).length,
		stop: () => server.stop(true),
	};
}

describe("RemoteAuthCredentialStore SSE integration", () => {
	let fx: BrokerFixture;
	let remote: RemoteAuthCredentialStore | undefined;
	isolateAnthropicEnv();

	beforeEach(async () => {
		fx = await startBrokerFixture();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		remote?.close();
		remote = undefined;
		await fx.close();
	});

	/** Opens the store under test against the fixture broker; `seed` passes the current snapshot as the initial one. */
	async function openRemote({
		seed,
		...options
	}: Partial<RemoteAuthCredentialStoreOptions> & { seed?: boolean } = {}): Promise<RemoteAuthCredentialStore> {
		const client = options.client ?? fx.client();
		const initialSnapshot = seed ? (await fetchSnapshotOk(client)).snapshot : undefined;
		remote = new RemoteAuthCredentialStore({ client, initialSnapshot, ...options });
		return remote;
	}

	async function identityKey(email: string): Promise<string> {
		const { snapshot } = await fetchSnapshotOk(fx.client());
		const key = snapshot.credentials.find(entry => entry.identityKey?.includes(email))?.identityKey;
		if (!key) throw new Error(`expected an OAuth identity for ${email}`);
		return key;
	}

	test("pollExternalChanges reports broker-side changes so a wrapping AuthStorage reloads", async () => {
		// Mirror `auth-gateway serve`: seed the acknowledged generation from the initial snapshot,
		// wrapped in an AuthStorage whose credential view only refreshes on reload().
		const store = await openRemote({ seed: true });
		const gateway = new AuthStorage(store);
		try {
			await gateway.credentials.reload();
			expect(await gateway.credentials.poll()).toBe(false);
			expect(providersOf(gateway.credentials.snapshot())).toEqual(["anthropic"]);

			await fx.storage.credentials.upsert("deepseek", { type: "api_key", key: "sk-repro" });
			await waitUntil(() => hasProvider(store, "deepseek"));
			expect(await gateway.credentials.poll()).toBe(true);
			expect(providersOf(gateway.credentials.snapshot())).toEqual(["anthropic", "deepseek"]);
			// One true per observed change.
			expect(await gateway.credentials.poll()).toBe(false);

			const deepseekId = store.snapshot.credentials.find(c => c.provider === "deepseek")!.id;
			expect(await fx.storage.credentials.disable(deepseekId, "logged out by test")).toBe(true);
			await waitUntil(() => !hasProvider(store, "deepseek"));
			expect(await gateway.credentials.poll()).toBe(true);
			expect(providersOf(gateway.credentials.snapshot())).toEqual(["anthropic"]);
		} finally {
			gateway.close();
		}
	});

	test("accepts a lower-generation authoritative snapshot after broker restart", async () => {
		const store = await openRemote({ seed: true });
		const gateway = new AuthStorage(store);
		try {
			await gateway.credentials.reload();
			// Drive the original broker above the generation its replacement starts at; acknowledge that view.
			for (const provider of ["deepseek", "openai", "xai"]) {
				await fx.storage.credentials.upsert(provider, { type: "api_key", key: `sk-${provider}` });
			}
			await waitUntil(() => store.snapshot.credentials.length === 4);
			const previousGeneration = store.snapshot.generation;
			expect(await gateway.credentials.poll()).toBe(true);
			expect(await gateway.credentials.poll()).toBe(false);

			// Replacement broker on the same address over a different credential set, at a lower generation.
			const { hostname, port } = new URL(fx.handle.url);
			await fx.close();
			const replacement = new SqliteAuthCredentialStore(new Database(":memory:"));
			await replacement.saveApiKey("google", "sk-restarted");
			fx = await startBrokerFixture({ store: replacement, bind: `${hostname}:${port}` });
			expect(fx.storage.credentials.generation).toBeLessThan(previousGeneration);

			// The reconnect's first SSE frame is authoritative despite its lower generation.
			await waitUntil(
				() => store.snapshot.generation < previousGeneration && providersOf(store.snapshot).join() === "google",
				4_000,
			);
			expect(await gateway.credentials.poll()).toBe(true);
			expect(providersOf(gateway.credentials.snapshot())).toEqual(["google"]);

			// Incremental events are ordered against the replacement baseline.
			await fx.storage.credentials.upsert("deepseek", { type: "api_key", key: "sk-after-restart" });
			await waitUntil(() => hasProvider(store, "deepseek"));
			expect(store.snapshot.generation).toBeLessThan(previousGeneration);
			expect(await gateway.credentials.poll()).toBe(true);
			expect(providersOf(gateway.credentials.snapshot())).toEqual(["deepseek", "google"]);
		} finally {
			gateway.close();
		}
	});

	// #19236: while the broker restarts, a reverse proxy without a route yet answers 404 with its own
	// body. That must not latch long-poll mode or disable usage reporting for the rest of the process.
	test("recovers the snapshot stream and usage reporting after a proxy 404 during a broker restart", async () => {
		const seen = new Map<string, number>();
		const proxy = startBrokerProxy(fx.handle.url, pathname => {
			seen.set(pathname, (seen.get(pathname) ?? 0) + 1);
			const restarting = pathname === "/v1/snapshot/stream" || pathname === "/v1/usage/observed";
			return restarting && seen.get(pathname) === 1 ? PROXY_404 : undefined;
		});
		try {
			const store = await openRemote({ client: fx.client({ url: proxy.url }), observedUsageFlushMs: 25 });
			store.recordObservedUsage([{ at: Date.now(), ...OBSERVED_ENTRY }]);
			await waitUntil(() => store.snapshot.credentials.length === 1, 5_000);
			await waitUntil(() => fx.storage.usage.clientSummary(0).clients.length === 1, 5_000);
			// One long-poll covers the 404, then the stream reconnects instead of latching long-poll.
			await waitUntil(() => proxy.hits("/v1/snapshot/stream") === 2, 5_000);
			expect(proxy.hits("/v1/snapshot")).toBe(1);
		} finally {
			proxy.stop();
		}
	});

	test("still falls back to long-poll and stops usage reports when the broker itself lacks the endpoints", async () => {
		const proxy = startBrokerProxy(fx.handle.url, pathname =>
			pathname === "/v1/snapshot/stream" || pathname === "/v1/usage/observed"
				? { body: JSON.stringify({ error: `No route: GET ${pathname}` }), contentType: "application/json" }
				: undefined,
		);
		try {
			const store = await openRemote({ client: fx.client({ url: proxy.url }), observedUsageFlushMs: 25 });
			store.recordObservedUsage([{ at: Date.now(), ...OBSERVED_ENTRY }]);
			await waitUntil(() => store.snapshot.credentials.length === 1, 5_000);
			await waitUntil(() => proxy.hits("/v1/usage/observed") === 1);
			store.recordObservedUsage([{ at: Date.now(), ...OBSERVED_ENTRY }]);
			// Real delay: proves the absence of further requests across several flush intervals.
			await Bun.sleep(150);
			expect(proxy.hits("/v1/snapshot/stream")).toBe(1);
			expect(proxy.hits("/v1/snapshot")).toBeGreaterThan(0);
			expect(proxy.hits("/v1/usage/observed")).toBe(1);
		} finally {
			proxy.stop();
		}
	});

	test("batches observed usage and reports it to the broker as per-install client usage", async () => {
		const store = await openRemote({ observedUsageFlushMs: 25 });
		const at = Date.now();
		const clients = () => fx.storage.usage.clientSummary(0).clients;
		const usage = (at: number, inputTokens: number, costUsd: number, extra: Partial<typeof OBSERVED_ENTRY> = {}) => ({
			...OBSERVED_ENTRY,
			at,
			inputTokens,
			outputTokens: inputTokens / 2,
			cacheReadTokens: inputTokens / 10,
			cacheWriteTokens: inputTokens / 20,
			costUsd,
			...extra,
		});
		// Same (provider, model) merges into one entry; a second model gets its own entry in the same flush.
		store.recordObservedUsage([usage(at, 100, 0.5)]);
		store.recordObservedUsage([
			usage(at + 1, 200, 1),
			usage(at + 2, 30, 0, { provider: "openai-codex", model: "gpt-y" }),
		]);
		await waitUntil(() => clients().length === 1);
		const [reported] = clients();
		expect(reported.installId.length).toBeGreaterThan(0);
		expect(reported.hostname).toBe(os.hostname());
		// The default identity carries the app label so broker-direct installs stay attributable.
		expect(reported.providers.every(p => p.app === "omp")).toBe(true);
		const anthropic = reported.providers.find(p => p.provider === "anthropic")!;
		const { requests, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = anthropic;
		expect([requests, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens]).toEqual([2, 300, 150, 30, 15]);
		expect(anthropic.costUsd).toBeCloseTo(1.5, 10);
		const codex = reported.providers.find(p => p.provider === "openai-codex");
		expect(codex).toMatchObject({ requests: 1, inputTokens: 30 });

		// A follow-up through the client-side AuthStorage facade (as the coding-agent reports per
		// assistant message) merges into the same 5-minute bucket instead of adding a row per flush.
		new AuthStorage(store).usage.observe({
			provider: "anthropic",
			model: "claude-x",
			at: at + 3,
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		});
		await waitUntil(() => clients()[0]?.providers.find(p => p.provider === "anthropic")?.requests === 3);

		// An explicit identity (the auth-gateway attributing a caller) gets its own client row.
		const attributed = { ...OBSERVED_ENTRY, at: at + 4, inputTokens: 7, outputTokens: 3, costUsd: 0.05 };
		// Two accounts of one provider stay apart in the same flush.
		const onAccount = { ...attributed, inputTokens: 1, account: "account:b" };
		store.recordObservedUsage([attributed, onAccount], {
			installId: "robomp-install",
			hostname: "robomp-box",
			app: "robomp",
		});
		await waitUntil(() => clients().length === 2);
		const robomp = clients().find(c => c.installId === "robomp-install");
		expect(robomp?.hostname).toBe("robomp-box");
		expect(robomp?.providers).toMatchObject([
			{
				app: "robomp",
				requests: 2,
				inputTokens: 8,
				sources: [
					{ account: undefined, inputTokens: 7 },
					{ account: "account:b", inputTokens: 1 },
				],
			},
		]);
	});

	test("a process that quits before the flush interval still reports its observed usage", async () => {
		// Mirrors `omp -p`: one turn, then postmortem.quit() well inside the default 10s flush interval.
		const entry = { ...OBSERVED_ENTRY, at: Date.now(), inputTokens: 12, outputTokens: 4, costUsd: 0.01 };
		const identity = { installId: "print-mode-install", hostname: "print-mode-host", app: "omp" };
		const script = `
			import { postmortem } from "@oh-my-pi/pi-utils";
			import { AuthBrokerClient, RemoteAuthCredentialStore } from ${JSON.stringify(AUTH_BROKER_MODULE)};
			const client = new AuthBrokerClient({ url: ${JSON.stringify(fx.handle.url)}, token: ${JSON.stringify(BROKER_TOKEN)} });
			const remote = new RemoteAuthCredentialStore({ client, streamSnapshots: false });
			remote.recordObservedUsage([${JSON.stringify(entry)}], ${JSON.stringify(identity)});
			await postmortem.quit(0);
		`;
		const child = Bun.spawn([process.execPath, "--eval", script], {
			cwd: import.meta.dir,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		});
		const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		expect(exitCode, stderr).toBe(0);
		const reported = fx.storage.usage.clientSummary(0).clients.find(c => c.installId === identity.installId);
		const expected = { ...entry, app: "omp", at: undefined, model: undefined };
		expect(reported?.providers).toEqual([expected]);
	});

	test("background sync parks after the idle window and resumes on the next store use", async () => {
		const client = fx.client();
		const openSpy = vi.spyOn(client, "openSnapshotStream");
		const store = await openRemote({ client, backgroundIdleMs: 150 });
		// Construction counts as activity: the stream opens immediately.
		await waitUntil(() => openSpy.mock.calls.length === 1);
		// Without foreground use the in-flight SSE request is aborted without close(); a leaked store
		// would otherwise pin the process forever (the git-tui hang).
		await waitUntil(() => openSpy.mock.calls[0]![0]!.signal!.aborted);
		// Real delay: the idle watchdog runs on real unref'd timers against a live SSE server.
		await Bun.sleep(300);
		expect(openSpy.mock.calls.length).toBe(1);
		// Any foreground use wakes the loop and re-establishes the stream.
		store.listAuthCredentials();
		await waitUntil(() => openSpy.mock.calls.length === 2);
		expect(openSpy.mock.calls[1]![0]!.signal!.aborted).toBe(false);
	});

	test("filters configured OAuth identities, leaves unlisted providers unrestricted, and calls onSnapshot raw", async () => {
		await fx.storage.credentials.upsert("anthropic", mintOAuthCredential("b"));
		await fx.storage.credentials.upsert("anthropic", { type: "api_key", key: "visible-api-key" });
		await fx.storage.credentials.upsert("openai-codex", mintOAuthCredential("codex"));
		const identities = new Set([await identityKey("a@example.com")]);
		const callbacks: Array<[SnapshotResponse, number]> = [];
		const store = await openRemote({
			seed: true,
			streamSnapshots: false,
			accountPool: new Map([["anthropic", identities]]),
			onSnapshot: (snapshot, generation) => callbacks.push([snapshot, generation]),
		});
		// The pool is resolved at construction; later mutation of the caller's set is ignored.
		identities.add(await identityKey("b@example.com"));
		const types = store.listAuthCredentials("anthropic").map(entry => entry.credential.type);
		expect(types.sort()).toEqual(["api_key", "oauth"]);
		expect(store.listAuthCredentials("openai-codex")).toHaveLength(1);
		// The constructor snapshot does not fire onSnapshot; broker snapshots do, unfiltered.
		expect(callbacks).toHaveLength(0);
		const refreshed = await store.refreshSnapshot();
		expect(refreshed.credentials.filter(entry => entry.credential.type === "oauth")).toHaveLength(2);
		expect(callbacks.map(([snapshot, generation]) => [snapshot.credentials.length, generation])).toEqual([
			[4, refreshed.generation],
		]);
	});

	test("a broker-refreshed Kiro login keeps the routing fields its API key needs", async () => {
		vi.spyOn(getProviderDefinition("kiro")!, "refreshToken").mockImplementation(async current => ({
			...current,
			access: "access-fresh",
			expires: Date.now() + 3_600_000,
		}));
		await fx.storage.credentials.upsert("kiro", {
			...mintOAuthCredential("kiro", Date.now() - 1_000),
			region: "us-east-1",
			accountId: "login-a",
		});
		const store = await openRemote();
		await waitUntil(() => hasProvider(store, "kiro"));
		const clientStorage = new AuthStorage(store);
		try {
			await clientStorage.credentials.reload();
			// `accessAll` refreshes the expired row in `tryOAuth`, without the key-selection preflight.
			const [access] = await clientStorage.oauth.accessAll("kiro");
			expect(access).toMatchObject({ ok: true, accessToken: "access-fresh", accountId: "login-a" });
			const apiKey = await clientStorage.keys.get("kiro", "kiro-session");
			expect(decodeKiroCredential(apiKey ?? "", {})).toMatchObject({
				token: "access-fresh",
				region: "us-east-1",
				loginId: "login-a",
			});
		} finally {
			clientStorage.close();
		}
	});

	test("an allow-list pool hides unlisted providers, API keys, and OAuth identities over snapshots and SSE", async () => {
		await fx.storage.credentials.upsert("anthropic", { type: "api_key", key: "hidden-anthropic-key" });
		await fx.storage.credentials.upsert("openai-codex", mintOAuthCredential("codex"));
		await fx.storage.credentials.upsert("openrouter", { type: "api_key", key: "visible-openrouter-key" });
		const store = await openRemote({
			seed: true,
			accountPool: new Map([
				["*", { accounts: new Set<string>(), apiKeys: false }],
				["anthropic", { accounts: new Set([await identityKey("a@example.com")]), apiKeys: false }],
				["openrouter", {}],
			]),
		});
		const visible = () => store.listAuthCredentials().map(entry => `${entry.provider}:${entry.credential.type}`);
		expect(visible().sort()).toEqual(["anthropic:oauth", "openrouter:api_key"]);
		await fx.storage.credentials.upsert("moonshot", { type: "api_key", key: "hidden-moonshot-key" });
		await fx.storage.credentials.upsert("anthropic", mintOAuthCredential("b"));
		// SSE deltas advance the generation without exposing the excluded entries.
		await waitUntil(() => store.snapshot.generation === fx.storage.credentials.generation);
		expect(visible().sort()).toEqual(["anthropic:oauth", "openrouter:api_key"]);
	});

	describe("broker-backed discovery account pools", () => {
		let tempDir = "";
		let poolPath = "";
		beforeEach(async () => {
			tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-broker-remote-store-"));
			poolPath = path.join(tempDir, "account-pool.json");
		});
		afterEach(async () => {
			await removeWithRetries(tempDir);
		});

		async function withDiscovered(
			options: Partial<DiscoverAuthStorageOptions>,
			fn: (discovered: AuthStorage) => Promise<void>,
		): Promise<void> {
			await withEnv(
				{
					OMP_AUTH_BROKER_URL: fx.handle.url,
					OMP_AUTH_BROKER_TOKEN: BROKER_TOKEN,
					OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: poolPath,
				},
				async () => {
					const discovered = await discoverAuthStorage({
						agentDir: tempDir,
						cachePath: path.join(tempDir, "snapshot-cache.enc"),
						...options,
					});
					try {
						await fn(discovered);
					} finally {
						discovered.close();
					}
				},
			);
		}
		const emails = (storage: AuthStorage) => storage.oauth.accounts("anthropic").map(account => account.email);

		test("loads allow-list rules from the account pool file once and rejects malformed ones", async () => {
			await fx.storage.credentials.upsert("anthropic", mintOAuthCredential("b"));
			await fx.storage.credentials.upsert("anthropic", { type: "api_key", key: "hidden-anthropic-key" });
			await fx.storage.credentials.upsert("openrouter", { type: "api_key", key: "visible-openrouter-key" });
			await fx.storage.credentials.upsert("moonshot", { type: "api_key", key: "hidden-moonshot-key" });
			const [a, b] = [await identityKey("a@example.com"), await identityKey("b@example.com")];
			const pool = (accounts: string[]) => ({
				"*": false,
				anthropic: { accounts, apiKeys: false },
				openrouter: true,
			});
			await Bun.write(poolPath, JSON.stringify(pool([a])));
			await withDiscovered({}, async discovered => {
				const visible = () =>
					discovered.credentials.snapshot().credentials.map(entry => `${entry.provider}:${entry.credential.type}`);
				expect(emails(discovered)).toEqual(["a@example.com"]);
				expect(visible().sort()).toEqual(["anthropic:oauth", "openrouter:api_key"]);
				await Bun.write(poolPath, JSON.stringify(pool([a, b])));
				await discovered.credentials.reload();
				expect(emails(discovered)).toEqual(["a@example.com"]);
			});
			await Bun.write(poolPath, JSON.stringify({ anthropic: { apiKeys: "no" } }));
			await expect(withDiscovered({ cachePath: path.join(tempDir, "invalid.enc") }, async () => {})).rejects.toThrow(
				'"apiKeys" that is not a boolean',
			);
		});

		test("prefers a programmatic SDK account pool over the environment file", async () => {
			poolPath = path.join(tempDir, "missing-account-pool.json");
			await withDiscovered({ accountPool: new Map([["anthropic", new Set()]]) }, async discovered => {
				expect(emails(discovered)).toEqual([]);
			});
		});
	});

	test("evicts cold sticky sessions while preserving recently accessed sessions", async () => {
		const store = await openRemote();
		const expires = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
		const key = (i: number) => `session:sticky:mock:${i}`;
		for (let i = 0; i < 4096; i++) store.setCache(key(i), "credential-1", expires);
		expect(store.getCache(key(0))).toBe("credential-1");
		for (let i = 4096; i < 5000; i++) store.setCache(key(i), "credential-1", expires);
		expect([store.getCache(key(0)), store.getCache(key(1)), store.getCache(key(4999))]).toEqual([
			"credential-1",
			null,
			"credential-1",
		]);
	});

	test("bounds cached request data even when one session key or value is large", async () => {
		const store = await openRemote();
		const expires = Math.floor(Date.now() / 1000) + 60;
		const payload = "x".repeat(2 * 1024 * 1024);
		for (const key of ["first", "second", "third"]) store.setCache(key, payload, expires);
		expect(store.getCache("first")).toBeNull();
		store.setCache("oversized", payload + payload + "!", expires);
		expect(store.getCache("oversized")).toBeNull();
		expect(store.getCache("third")).toBe(payload);
	});
});

test("pollExternalChanges detects a replaced credential even when the broker generation repeats", async () => {
	// Only id/provider/credential feed the content fingerprint, so the key drives change detection.
	const snapshotWithKey = (key: string): SnapshotResponse => ({
		generation: 5,
		generatedAt: Date.now(),
		serverNowMs: Date.now(),
		refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: 0 },
		credentials: [
			{ id: 1, provider: "deepseek", credential: { type: "api_key", key }, identityKey: null, rotatesInMs: null },
		],
	});
	let current = snapshotWithKey("sk-old");
	// Background long-polls always report "unchanged", so refreshSnapshot() is the sole driver.
	const client = {
		async fetchSnapshot(opts: FetchSnapshotOptions = {}): Promise<FetchSnapshotResult> {
			if (opts.ifGenerationGt !== undefined) return { status: 304, generation: current.generation };
			return { status: 200, snapshot: current, generation: current.generation };
		},
	};
	const store = new RemoteAuthCredentialStore({
		client: client as unknown as AuthBrokerClient,
		initialSnapshot: current,
		streamSnapshots: false,
		backgroundIdleMs: 0,
	});
	try {
		expect(store.pollExternalChanges()).toBe(false);
		// An identical re-fetch (same generation, same content) stays quiet.
		current = snapshotWithKey("sk-old");
		await store.refreshSnapshot();
		expect(store.pollExternalChanges()).toBe(false);
		// A restarted broker replaces the key while its generation lands back on the acknowledged 5.
		current = snapshotWithKey("sk-new");
		await store.refreshSnapshot();
		expect(store.snapshot.generation).toBe(5);
		expect(store.pollExternalChanges()).toBe(true);
		expect(store.pollExternalChanges()).toBe(false);
	} finally {
		store.close();
	}
});
