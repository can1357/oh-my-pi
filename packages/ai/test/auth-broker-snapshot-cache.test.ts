import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import {
	flushAuthBrokerSnapshotCacheWrites,
	readAuthBrokerSnapshotCache,
	type SnapshotResponse,
	scheduleAuthBrokerSnapshotCacheWrite,
	writeAuthBrokerSnapshotCache,
} from "@oh-my-pi/pi-ai/auth-broker";
import { TempDir } from "@oh-my-pi/pi-utils";

const TOKEN = "broker-cache-token";
const URL = "http://127.0.0.1:8765";
const VERSION_OFFSET = 4;
const IV_OFFSET = VERSION_OFFSET + 1;
const HEADER_LENGTH = IV_OFFSET + 12;

function makeSnapshot(generatedAt: number, generation = 7): SnapshotResponse {
	return {
		generation,
		generatedAt,
		serverNowMs: generatedAt,
		refresher: { enabled: true, intervalMs: 60_000, skewMs: 300_000, nextSweepInMs: 10_000 },
		credentials: [
			{
				id: 1,
				provider: "anthropic",
				credential: { type: "api_key", key: "secret-api-key" },
				identityKey: null,
				rotatesInMs: null,
			},
		],
	};
}

/** Decrypts with the version-1 scheme (key = SHA-256(token), AAD = url only). */
async function decryptAsVersion1(payload: Uint8Array): Promise<Uint8Array | null> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(TOKEN));
	const key = await crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["decrypt"]);
	const iv = payload.slice(IV_OFFSET, HEADER_LENGTH);
	const additionalData = new TextEncoder().encode(URL);
	try {
		return new Uint8Array(
			await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, key, payload.slice(HEADER_LENGTH)),
		);
	} catch {
		return null;
	}
}

describe("auth-broker snapshot cache", () => {
	let temp: TempDir;
	let cachePath = "";
	const write = (snapshot: SnapshotResponse) =>
		writeAuthBrokerSnapshotCache({ path: cachePath, token: TOKEN, url: URL, snapshot });
	const read = (overrides: { token?: string; url?: string; ttlMs?: number; now?: number } = {}) =>
		readAuthBrokerSnapshotCache({
			path: cachePath,
			token: overrides.token ?? TOKEN,
			url: overrides.url ?? URL,
			ttlMs: overrides.ttlMs ?? 60_000,
			now: () => overrides.now ?? 1_001_000,
		});

	beforeEach(async () => {
		temp = await TempDir.create("@auth-broker-snapshot-cache-");
		cachePath = temp.join("snapshot.enc");
	});

	afterEach(() => temp.remove());

	test("round-trips an encrypted snapshot and writes mode 0600", async () => {
		const snapshot = makeSnapshot(1_000_000);
		await write(snapshot);
		// POSIX permission bits do not exist on Windows (stat reports 0666).
		if (process.platform !== "win32") expect((await fs.stat(cachePath)).mode & 0o777).toBe(0o600);
		const payload = await fs.readFile(cachePath);
		expect(payload[VERSION_OFFSET]).toBe(2);
		expect(new TextDecoder().decode(payload)).not.toContain("secret-api-key");
		expect(await read()).toEqual(snapshot);
	});

	test("rebases rotation countdowns onto the read time", async () => {
		const snapshot = makeSnapshot(1_000_000);
		snapshot.credentials[0]!.rotatesInMs = 90_000;
		await write(snapshot);
		expect((await read({ ttlMs: 600_000, now: 1_040_000 }))?.credentials[0]?.rotatesInMs).toBe(50_000);
		expect((await read({ ttlMs: 600_000, now: 1_200_000 }))?.credentials[0]?.rotatesInMs).toBe(0);
	});

	test("sweeps abandoned temp files without touching a concurrent write", async () => {
		const stale = `${cachePath}.1234.stale.tmp`;
		const active = `${cachePath}.5678.active.tmp`;
		await Promise.all([Bun.write(stale, "stale"), Bun.write(active, "active")]);
		const old = new Date(Date.now() - 2 * 60 * 60_000);
		await fs.utimes(stale, old, old);
		await write(makeSnapshot(Date.now()));
		expect(await Bun.file(stale).exists()).toBeFalse();
		expect(await Bun.file(active).exists()).toBeTrue();
	});

	test("scheduled writes coalesce a burst and flush its newest snapshot", async () => {
		const schedule = (snapshot: SnapshotResponse) =>
			scheduleAuthBrokerSnapshotCacheWrite({ path: cachePath, token: TOKEN, url: URL, snapshot });
		const first = makeSnapshot(1_000_000);
		schedule(first);
		await flushAuthBrokerSnapshotCacheWrites();
		expect(await read()).toEqual(first);

		const third = makeSnapshot(1_000_900, 9);
		schedule(makeSnapshot(1_000_500, 8));
		schedule(third);
		// The burst's tail waits out the coalescing window until flushed.
		await flushAuthBrokerSnapshotCacheWrites();
		expect(await read()).toEqual(third);
	});

	test("authenticates the version so a version 2 payload cannot be opened as version 1", async () => {
		await write(makeSnapshot(1_000_000));
		const payload = await fs.readFile(cachePath);
		payload[VERSION_OFFSET] = 1;
		expect(await decryptAsVersion1(payload)).toBeNull();
		await Bun.write(cachePath, payload);
		expect(await read()).toBeNull();
	});

	test("enforces generatedAt-based TTL", async () => {
		const snapshot = makeSnapshot(10_000);
		await write(snapshot);
		expect(await read({ ttlMs: 100, now: 10_100 })).toEqual(snapshot);
		expect(await read({ ttlMs: 100, now: 10_101 })).toBeNull();
	});

	const flipLastByte = async () => {
		const payload = await fs.readFile(cachePath);
		payload[payload.byteLength - 1] ^= 0xff;
		await Bun.write(cachePath, payload);
	};
	test.each([
		["the token differs", async () => {}, { token: "wrong-token" }],
		["the url binding differs", async () => {}, { url: "http://127.0.0.1:9999" }],
		["the ciphertext was tampered with", flipLastByte, {}],
		["the file is missing", () => fs.rm(cachePath), {}],
		["the file is too short", () => Bun.write(cachePath, new Uint8Array([0x4f, 0x4d])), {}],
		["the file is unencrypted", () => Bun.write(cachePath, JSON.stringify(makeSnapshot(1_000_000))), {}],
		["the snapshot is schema-invalid", () => write({ generation: 1 } as unknown as SnapshotResponse), {}],
	])("returns null when %s", async (_name, corrupt, overrides) => {
		await write(makeSnapshot(1_000_000));
		await corrupt();
		expect(await read(overrides)).toBeNull();
	});
});
