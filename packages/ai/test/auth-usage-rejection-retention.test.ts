import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { openaiCodexUsageProvider } from "@oh-my-pi/pi-ai/usage/openai-codex";

const provider = "openai-codex";

type Probe = 401 | 403 | "ok" | "timeout";

describe("usage auth rejection across later probes (#23723)", () => {
	let store: SqliteAuthCredentialStore;
	let now: number;
	let probes: number;
	let respond: Probe;

	const fetchUsage: FetchImpl = async () => {
		probes += 1;
		if (respond === "timeout") throw new DOMException("The operation timed out.", "TimeoutError");
		if (respond !== "ok") return new Response("rejected", { status: respond });
		return Response.json({
			plan_type: "pro",
			rate_limit: {
				primary_window: { used_percent: 10, limit_window_seconds: 18_000, reset_at: Math.floor(now / 1000) + 3600 },
			},
		});
	};

	beforeEach(() => {
		store = new SqliteAuthCredentialStore(new Database(":memory:"));
		now = Date.now();
		probes = 0;
	});
	afterEach(() => {
		setSystemTime();
		store.close();
	});

	async function login(access: string, lifetimeMs = 9 * 24 * 60 * 60_000): Promise<void> {
		const storage = new AuthStorage(store);
		await storage.credentials.reload();
		await storage.credentials.set(provider, {
			type: "oauth",
			access,
			refresh: `${access}-refresh`,
			expires: now + lifetimeMs,
			accountId: "account-1",
			email: "user@example.com",
		});
	}

	/** One `omp usage` run: a new process over the shared database, past every earlier cooldown. */
	async function run(response: Probe): Promise<number | undefined> {
		respond = response;
		now += 60 * 60_000;
		setSystemTime(new Date(now));
		const storage = new AuthStorage(store, {
			usageProviderResolver: name => (name === provider ? openaiCodexUsageProvider : undefined),
			usageFetch: fetchUsage as typeof fetch,
			refreshOAuthCredential: async (_provider, _id, credential) => ({
				...credential,
				access: "access-refreshed",
				expires: now + 9 * 24 * 60 * 60_000,
			}),
		});
		await storage.credentials.reload();
		const before = probes;
		await storage.usage.reports();
		expect(probes).toBeGreaterThan(before);
		const [row] = storage.credentials.list(provider);
		return storage.usage.authRejection(provider, row.id);
	}

	it("keeps the rejection through repeated timed-out probes", async () => {
		await login("access-1");
		expect(await run(401)).toBe(401);
		expect(await run("timeout")).toBe(401);
		expect(await run("timeout")).toBe(401);
	});

	it("drops the rejection once a probe succeeds, and a later timeout does not bring it back", async () => {
		await login("access-1");
		expect(await run(401)).toBe(401);
		expect(await run("ok")).toBeUndefined();
		expect(await run("timeout")).toBeUndefined();
	});

	it("does not carry a rejection over to a new login of the same account", async () => {
		await login("access-1");
		expect(await run(401)).toBe(401);
		await login("access-2");
		expect(await run("timeout")).toBeUndefined();
	});

	it("replaces the rejection with a newer one", async () => {
		await login("access-1");
		expect(await run(401)).toBe(401);
		expect(await run(403)).toBe(403);
		expect(await run("timeout")).toBe(403);
	});

	it("keeps the rejection of a token the probe had just refreshed", async () => {
		await login("access-1", 0);
		expect(await run(401)).toBe(401);
		expect(await run("timeout")).toBe(401);
	});

	it("reports no rejection for a timeout with none before it", async () => {
		await login("access-1");
		expect(await run("timeout")).toBeUndefined();
	});
});
