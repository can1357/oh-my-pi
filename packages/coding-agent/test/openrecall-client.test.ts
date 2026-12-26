import { describe, expect, test } from "bun:test";
import { createCipheriv, createHmac, createHash, scryptSync } from "node:crypto";
import { OpenRecallClient, makeEntryKey } from "../src/openrecall/client";

const PASS = "test-openrecall-passphrase";
const NS = "user:test";

function keyFor(namespace: string, prefix: string): Buffer {
	const salt = createHash("sha256").update(`${prefix}${namespace}`).digest();
	return scryptSync(PASS, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

function encryptProviderLayout(key: Buffer, entryKey: string, plaintext: string): string {
	const pt = Buffer.from(plaintext, "utf8");
	const nonce = createHmac("sha256", key)
		.update(entryKey)
		.update(Buffer.from([0]))
		.update(pt)
		.digest()
		.subarray(0, 12);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(entryKey, "utf8"));
	const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
	const tag = cipher.getAuthTag();
	return Buffer.concat([Buffer.from([1]), nonce, ct, tag]).toString("base64");
}

describe("OpenRecallClient", () => {
	test("saves canonical blobs and decrypts its own writes over a fake server", async () => {
		const entries: Record<string, string> = {};
		const client = new OpenRecallClient({
			url: "http://openrecall.test",
			namespace: NS,
			passphrase: PASS,
		});
		// Replace fetch with a tiny in-memory server for this client.
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = new URL(String(input));
			const path = decodeURIComponent(url.pathname.replace(/^\/api\/memory\//, ""));
			if (init?.method === "PUT" && path === NS) {
				const body = JSON.parse(String(init.body)) as { entries: Record<string, string> };
				Object.assign(entries, body.entries);
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			if (init?.method === "GET" && path === NS) {
				return new Response(JSON.stringify({ content: { entries } }), { status: 200 });
			}
			if (init?.method === "DELETE" && path === NS) {
				delete entries[url.searchParams.get("key") ?? ""];
				return new Response(JSON.stringify({ ok: true }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		}) as unknown as typeof fetch;
		try {
			const id = await client.save({ content: "remember the deploy freeze", context: "ops" });
			expect(Object.keys(entries)).toEqual([id]);
			const hits = await client.recall("deploy freeze");
			expect(hits).toHaveLength(1);
			expect(hits[0]!.key).toBe(id);
			expect(hits[0]!.content).toContain("deploy freeze");
			expect(hits[0]!.content).toContain("## Context");
			expect(await client.listKeys()).toEqual([id]);
			expect(await client.clear()).toBe(1);
			expect(await client.listKeys()).toEqual([]);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("decrypts provider tag-last blobs under both salt prefixes", async () => {
		const entries: Record<string, string> = {
			"current.md": encryptProviderLayout(keyFor(NS, "openrecall:"), "current.md", "current salt entry"),
			"legacy.md": encryptProviderLayout(keyFor(NS, "memlawb:"), "legacy.md", "legacy salt entry"),
		};
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ content: { entries } }), { status: 200 })) as unknown as typeof fetch;
		try {
			const client = new OpenRecallClient({ url: "http://openrecall.test", namespace: NS, passphrase: PASS });
			const hits = await client.recall("");
			expect(hits.map(hit => hit.key).sort()).toEqual(["current.md", "legacy.md"]);
			const legacy = await client.recall("legacy salt");
			expect(legacy[0]?.content).toBe("legacy salt entry");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("wrong passphrase skips undecryptable entries instead of leaking ciphertext", async () => {
		const entries = {
			"secret.md": encryptProviderLayout(keyFor(NS, "openrecall:"), "secret.md", "hidden"),
		};
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ content: { entries } }), { status: 200 })) as unknown as typeof fetch;
		try {
			const client = new OpenRecallClient({ url: "http://openrecall.test", namespace: NS, passphrase: "wrong" });
			expect(await client.recall("")).toEqual([]);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test("makeEntryKey produces a stable dated path with a content hash", () => {
		const key = makeEntryKey("Deploy freeze Friday!\nmore", 1_700_000_000_000);
		expect(key).toMatch(/^omp-memory\/2023-11-14\/deploy-freeze-friday-[a-f0-9]{8}\.md$/);
	});
});
