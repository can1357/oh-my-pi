import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { writeAuthBrokerSnapshotCache } from "@oh-my-pi/pi-ai/auth-broker";
import type {
	BlobBrokerDoctorCheck,
	BlobBrokerPurgeRequest,
	BlobBrokerPurgeResponse,
	BlobBrokerStatus,
} from "@oh-my-pi/pi-coding-agent/blob-broker/protocol";
import { ProviderFileCache } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-file-types";
import {
	type ImagesCliDependencies,
	type ImagesCommandArgs,
	type ImagesResolvedConfig,
	runImagesCommand,
} from "@oh-my-pi/pi-coding-agent/cli/images-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type FetchImpl, getAgentDbPath, getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { saveEnv, startTestBroker, type TestBroker } from "./helpers/t-coding-agen-41";

let root: string;
let requests: Array<{ pathname: string; body: unknown }>;
let routes: Map<string, (body: unknown) => unknown>;
let stdout: string[];
let stderr: string[];
const originalExitCode = process.exitCode;

const counters = (imageCount: number, inlineBytes: number, referenceBytes: number, entries = 1) => ({
	entries,
	imageCount,
	inlineBytes,
	referenceBytes,
	savedBytes: inlineBytes - referenceBytes,
});

const status: BlobBrokerStatus = {
	baseUrl: "https://public.example.test/capability/never-render-this",
	lazy: true,
	configKey: "test-config",
	savings: {
		journalPath: "/daemon/image-savings.jsonl",
		...counters(3, 15_000, 600, 2),
		byDestination: { direct: counters(2, 10_000, 400), "provider-files": counters(1, 5_000, 200) },
	},
	metrics: {
		activeBlobs: 3,
		eagerBlobs: 1,
		lazyBlobs: 2,
		residentBytes: 1024,
		diskBytes: 2048,
		bytesServed: 8192,
		hits: 7,
		misses: 1,
		duplicateTokenGets: 2,
	},
	recentFetches: [
		{ fetcherId: "openai", corroborated: true, timestamp: 1, method: "GET", found: true, tokenSuffix: "safe-tail" },
		{ fetcherId: null, corroborated: false, timestamp: 2, method: "HEAD", found: false, tokenSuffix: null },
	],
};

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-images-cli-"));
	requests = [];
	routes = new Map();
	stdout = [];
	stderr = [];
	process.exitCode = 0;
	spyOn(process.stdout, "write").mockImplementation(chunk => stdout.push(String(chunk)) > 0);
	spyOn(process.stderr, "write").mockImplementation(chunk => stderr.push(String(chunk)) > 0);
});

afterEach(async () => {
	spyOn(process.stdout, "write").mockRestore();
	spyOn(process.stderr, "write").mockRestore();
	process.exitCode = originalExitCode;
	await fs.rm(root, { recursive: true, force: true });
});

/** The daemon: a JSON round-trip through `routes`; unrouted calls answer like an unreachable daemon. */
async function daemon<T>(pathname: string, body?: unknown): Promise<T | null> {
	requests.push({ pathname, body });
	const handler = routes.get(pathname);
	return handler ? (JSON.parse(JSON.stringify(await handler(body))) as T) : null;
}

const providerFileCachePath = () => path.join(root, "provider-files.json");
const savingsJournalPath = () => path.join(root, "savings.jsonl");

function dependencies(overrides: Partial<ImagesCliDependencies> = {}): Partial<ImagesCliDependencies> {
	const config: ImagesResolvedConfig = {
		enabled: true,
		orderedBackends: ["direct"],
		configs: [
			{
				kind: "direct",
				options: {},
				credentials: {},
				publicBaseUrl: "https://public.example.test",
				bindHost: "127.0.0.1",
			},
		],
		providerFileCachePath: providerFileCachePath(),
		savingsJournalPath: savingsJournalPath(),
	};
	return {
		loadSettings: async () => Settings.isolated(),
		resolveConfig: () => config,
		queryStatus: () => daemon("/status"),
		queryDoctor: (_projectDir, request) => daemon("/doctor", request),
		queryProbe: (_projectDir, _config, options) => daemon("/probe", options),
		queryPurge: (_projectDir, request) => daemon("/purge", request),
		openLocalCredentials: async () => ({ listAuthCredentials: () => [], close() {} }),
		...overrides,
	};
}

function run(action: ImagesCommandArgs["action"], flags: ImagesCommandArgs["flags"] = {}, deps = dependencies()) {
	stdout.length = 0;
	return runImagesCommand({ action, flags: { dir: root, ...flags } }, deps);
}

const output = () => stdout.join("");

function purgeResponse(overrides: Partial<BlobBrokerPurgeResponse> = {}): BlobBrokerPurgeResponse {
	return {
		applied: true,
		purgedBlobs: 0,
		reclaimedBytes: 0,
		publications: [],
		remoteDeletes: [],
		attempted: 0,
		deleted: 0,
		errors: [],
		...overrides,
	};
}

function writeProviderFile(credential: string): void {
	const cache = new ProviderFileCache(providerFileCachePath(), { saveDebounceMs: 60_000 });
	cache.set("openai", credential, "a".repeat(64), {
		provider: "openai",
		id: "file-test-1",
		mimeType: "image/png",
		bytes: 321,
		delete: {
			method: "DELETE",
			url: "https://api.openai.com/v1/files/file-test-1",
			headers: { Authorization: `Bearer ${credential}` },
		},
	});
	cache.save();
}

const providerFileEntries = () => new ProviderFileCache(providerFileCachePath()).status().entries;

const authWith = (credential?: string) => async () => {
	const storage = await AuthStorage.create(":memory:");
	if (credential) storage.keys.setRuntime("openai", credential);
	return storage;
};

describe("images status", () => {
	test("renders fetcher attribution, duplicate GETs, and aggregate savings as text and one JSON document", async () => {
		routes.set("/status", () => status);

		await run("status");
		for (const line of [
			"2 duplicate GETs",
			"Recent fetch: openai; corroborated=yes; GET hit",
			"Recent fetch: unknown; corroborated=no; HEAD miss",
			"14.1KB",
			"14.6KB inline → 600B references",
		]) {
			expect(output()).toContain(line);
		}
		expect(output()).not.toContain("never-render-this");

		const jsonResult = await run("status", { json: true });
		const parsed = JSON.parse(output()) as typeof jsonResult;
		expect(parsed).toEqual(jsonResult);
		if (parsed.action !== "status" || !("daemon" in parsed)) throw new Error("Expected a status with a daemon");
		expect(parsed.daemon.metrics?.duplicateTokenGets).toBe(2);
		expect(parsed.daemon.recentFetches?.map(event => event.fetcherId)).toEqual(["openai", null]);
		expect(parsed.savings).toMatchObject(counters(3, 15_000, 600, 2));
		expect(stderr).toEqual([]);
	});

	test("reports a stopped daemon with journal savings in text and JSON without treating it as a command failure", async () => {
		const record = (destination: string, imageCount: number, inlineBytes: number, referenceBytes: number) =>
			JSON.stringify({
				timestamp: 1,
				provider: "p",
				model: "m",
				destination,
				...counters(imageCount, inlineBytes, referenceBytes),
			});
		await Bun.write(
			savingsJournalPath(),
			`${record("direct", 2, 10_000, 400)}\n${record("provider-files", 1, 5_000, 200)}\n`,
		);

		expect(await run("status")).toMatchObject({ action: "status", exitCode: 0, daemon: { state: "stopped" } });
		expect(output()).toContain("Daemon: stopped");
		expect(output()).toContain("14.6KB inline → 600B references");

		await run("status", { json: true });
		expect(JSON.parse(output())).toMatchObject({
			daemon: { state: "stopped" },
			savings: counters(3, 15_000, 600, 2),
		});
		expect(stderr).toEqual([]);
	});
});

test.each([
	{ status: "pass" as const, ok: true, exitCode: 0, healthy: true, marker: "[OK]" },
	{ status: "warn" as const, ok: true, exitCode: 0, healthy: true, marker: "[WARN]" },
	{ status: "fail" as const, ok: false, exitCode: 1, healthy: false, marker: "[ERROR]" },
])("images doctor maps a $status check to exit code $exitCode", async scenario => {
	const check: BlobBrokerDoctorCheck = {
		name: `remote-${scenario.status}`,
		ok: scenario.ok,
		status: scenario.status,
		detail: "checked",
	};
	routes.set("/doctor", () => ({ status, checks: [check] }));
	const result = await run("doctor");
	expect(result).toMatchObject({ action: "doctor", exitCode: scenario.exitCode, healthy: scenario.healthy });
	expect(output()).toContain(`${scenario.marker} daemon:remote-${scenario.status}`);
	expect(stderr).toEqual([]);
});

test("images probe renders successful and failed probes and forwards the timeout", async () => {
	routes.set("/probe", () => ({ ok: true, durationMs: 37, detail: "public URL returned 200" }));
	expect(await run("probe", { timeout: 4 })).toMatchObject({ action: "probe", exitCode: 0, ok: true, durationMs: 37 });
	expect(output()).toContain("Image probe passed in 37 ms");
	expect(requests.at(-1)?.body).toEqual({ timeoutMs: 4_000 });

	routes.set("/probe", () => ({ ok: false, durationMs: 51, detail: "public URL returned 503" }));
	expect(await run("probe")).toMatchObject({ action: "probe", exitCode: 1, ok: false, durationMs: 51 });
	expect(output()).toContain("Image probe failed in 51 ms");
	expect(stderr).toEqual([]);
});

describe("images purge with an auth broker", () => {
	const TOKEN = "images-purge-broker-token";
	const UPLOADED_WITH = "uploaded-with-this-key";
	const previousAgentDir = getAgentDir();
	let restoreEnv: () => void;
	let broker: TestBroker;
	let cachePath: string;

	beforeEach(async () => {
		restoreEnv = saveEnv([
			"OMP_AGENT_DIR",
			"OMP_AUTH_BROKER_URL",
			"OMP_AUTH_BROKER_TOKEN",
			"OMP_AUTH_BROKER_SNAPSHOT_CACHE",
			"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
			"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
		]);
		delete process.env.OMP_AUTH_BROKER_ACCOUNT_POOL_FILE;
		setAgentDir(path.join(root, "agent"));
		cachePath = path.join(root, "snapshot.enc");
		broker = await startTestBroker(path.join(root, "broker.db"), TOKEN);
		process.env.OMP_AUTH_BROKER_URL = broker.url;
		process.env.OMP_AUTH_BROKER_TOKEN = TOKEN;
		process.env.OMP_AUTH_BROKER_SNAPSHOT_CACHE = cachePath;
		process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "3600000";
	});

	afterEach(async () => {
		await broker[Symbol.asyncDispose]();
		setAgentDir(previousAgentDir);
		restoreEnv();
	});

	const brokerLogin = async (key: string) => {
		await broker.store.saveApiKey("openai", key);
		await broker.storage.credentials.reload();
	};

	const cases: Array<[string, () => Promise<void>]> = [
		["only the broker holds the credential", () => brokerLogin(UPLOADED_WITH)],
		[
			"the broker serves another login than the local one that uploaded it",
			async () => {
				await brokerLogin("another-key");
				const local = await SqliteAuthCredentialStore.open(getAgentDbPath());
				await local.saveApiKey("openai", UPLOADED_WITH);
				local.close();
			},
		],
		[
			"the cached broker snapshot predates the login",
			async () => {
				await brokerLogin(UPLOADED_WITH);
				const now = Date.now();
				await writeAuthBrokerSnapshotCache({
					path: cachePath,
					token: TOKEN,
					url: broker.url,
					snapshot: {
						generation: 0,
						generatedAt: now,
						serverNowMs: now,
						refresher: { enabled: false, intervalMs: 60_000, skewMs: 300_000, nextSweepInMs: 60_000 },
						credentials: [],
					},
				});
			},
		],
	];
	test.each(cases)("--apply deletes a file when %s", async (_label, seed) => {
		await seed();
		writeProviderFile(UPLOADED_WITH);
		routes.set("/purge", () => purgeResponse());
		const deleted: string[] = [];
		const { openLocalCredentials: _stub, ...deps } = dependencies({
			fetch: async (input, init) => {
				deleted.push(`${init?.method} ${String(input)}`);
				return Response.json({ deleted: true });
			},
		});

		expect(await run("purge", { apply: true, all: true }, deps)).toMatchObject({
			exitCode: 0,
			providerFiles: { selected: 1, deleted: 1, skippedAuth: 0 },
		});
		expect(deleted).toEqual(["DELETE https://api.openai.com/v1/files/file-test-1"]);
		expect(providerFileEntries()).toBe(0);
	});
});

describe("images purge", () => {
	test("is a dry-run by default and sends the apply mutation boundary explicitly", async () => {
		writeProviderFile("dry-run-secret");
		routes.set("/purge", body => purgeResponse({ applied: (body as BlobBrokerPurgeRequest).apply === true }));
		let authOpened = 0;
		const dryRun = await run(
			"purge",
			{ all: true },
			dependencies({
				openAuthStorage: () => {
					authOpened++;
					return AuthStorage.create(":memory:");
				},
			}),
		);

		expect(dryRun).toMatchObject({
			action: "purge",
			exitCode: 0,
			applied: false,
			providerFiles: { selected: 1, deleted: 0 },
		});
		expect(requests.at(-1)?.body).toEqual({ apply: false, all: true, expiredOnly: false });
		expect(authOpened).toBe(0);
		expect(providerFileEntries()).toBe(1);
		expect(output()).toContain("dry-run; pass --apply to delete");
	});

	test("--apply performs daemon and provider-native deletion when matching credentials resolve", async () => {
		const credential = "openai-native-delete-secret";
		writeProviderFile(credential);
		routes.set("/purge", () => purgeResponse({ purgedBlobs: 1, reclaimedBytes: 321, attempted: 1, deleted: 1 }));
		const providerRequests: Array<{ url: string; method?: string; authorization: string | null }> = [];
		const providerFetch: FetchImpl = async (input, init) => {
			providerRequests.push({
				url: String(input),
				method: init?.method,
				authorization: new Headers(init?.headers).get("authorization"),
			});
			return Response.json({ deleted: true });
		};

		const result = await run(
			"purge",
			{ apply: true, all: true, json: true },
			dependencies({ openAuthStorage: authWith(credential), fetch: providerFetch }),
		);

		expect(result).toMatchObject({
			action: "purge",
			exitCode: 0,
			applied: true,
			providerFiles: { selected: 1, deleted: 1, skippedAuth: 0 },
		});
		expect(requests.at(-1)?.body).toEqual({ apply: true, all: true, expiredOnly: false });
		expect(providerRequests).toEqual([
			{
				url: "https://api.openai.com/v1/files/file-test-1",
				method: "DELETE",
				authorization: `Bearer ${credential}`,
			},
		]);
		expect(providerFileEntries()).toBe(0);
		expect(JSON.parse(output())).toEqual(result);
		expect(output()).not.toContain(credential);
		expect(stderr).toEqual([]);
	});

	test("keeps provider-file metadata and fails safely when the matching credential is unavailable", async () => {
		writeProviderFile("unavailable-secret");
		routes.set("/purge", () => purgeResponse());
		const result = await run("purge", { apply: true, all: true }, dependencies({ openAuthStorage: authWith() }));

		expect(result).toMatchObject({
			action: "purge",
			exitCode: 1,
			providerFiles: { selected: 1, deleted: 0, skippedAuth: 1 },
		});
		expect(providerFileEntries()).toBe(1);
		expect(output()).toContain("matching authentication was unavailable");
		expect(output()).not.toContain("unavailable-secret");
	});

	test("redacts daemon remote-deletion credentials and capability URLs from text and JSON errors", async () => {
		const secret = "deletion-secret";
		const capability = "https://hooks.example.test/delete/full-capability?token=full-token";
		routes.set("/purge", () =>
			purgeResponse({
				purgedBlobs: 1,
				reclaimedBytes: 12,
				publications: [{ url: "https://cdn.example.test/full-read-token", destination: "direct", bytes: 12 }],
				remoteDeletes: [{ method: "DELETE", url: capability, headers: { Authorization: `Bearer ${secret}` } }],
				attempted: 1,
				errors: [`DELETE ${capability} failed with Bearer ${secret}`],
			}),
		);
		const leaks = [secret, "full-token", "full-capability", "full-read-token"];

		expect(await run("purge", { apply: true, all: true })).toMatchObject({ action: "purge", exitCode: 1 });
		expect(output()).toContain("https://hooks.example.test");
		expect(output()).toContain("Bearer [redacted]");
		for (const leak of leaks) expect(output()).not.toContain(leak);

		await run("purge", { apply: true, all: true, json: true });
		const parsed = JSON.parse(output()) as { daemon: { publications?: unknown[]; remoteDeletes?: unknown[] } };
		expect(parsed.daemon.publications).toBeUndefined();
		expect(parsed.daemon.remoteDeletes).toBeUndefined();
		for (const leak of leaks) expect(output()).not.toContain(leak);
		expect(stderr).toEqual([]);
	});
});
