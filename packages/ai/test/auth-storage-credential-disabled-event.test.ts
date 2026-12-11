import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import {
	AuthStorage,
	type AuthStorageOptions,
	type CredentialDisabledEvent,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { logger } from "@oh-my-pi/pi-utils";
import { oauthCredential } from "./helpers/uai1";

const CAUSE = "oauth refresh failed: invalid_grant";
const ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
const IDENTITY = { email: "alice@example.com", accountId: "alice", orgId: "org-1", orgName: "Example Org" };

async function seed(auth: AuthStorage, provider = "anthropic"): Promise<void> {
	await auth.credentials.set(provider, oauthCredential(provider, { ...IDENTITY, expires: Date.now() - 60_000 }));
}

async function disable(auth: AuthStorage, id: number, provider = "anthropic"): Promise<void> {
	expect(await auth.credentials.disable(id, CAUSE)).toBe(true);
	expect(auth.credentials.has(provider)).toBe(false);
}

describe("AuthStorage credential_disabled subscriptions", () => {
	let auth: AuthStorage | undefined;
	const env = new Map<string, string | undefined>();

	beforeEach(() => {
		// Environment keys bypass OAuth refresh, so suppress them before probing.
		for (const key of ENV) {
			env.set(key, process.env[key]);
			delete process.env[key];
		}
	});
	afterEach(() => {
		auth?.close();
		auth = undefined;
		vi.restoreAllMocks();
		for (const [key, value] of env) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		env.clear();
	});

	async function open(onCredentialDisabled?: AuthStorageOptions["onCredentialDisabled"]): Promise<AuthStorage> {
		auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), { onCredentialDisabled });
		await seed(auth);
		return auth;
	}

	test.each(["refresh failure", "manual disable"])("reports row identity and logs on %s", async source => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const events: CredentialDisabledEvent[] = [];
		const storage = await open(event => {
			events.push(event);
		});
		if (source === "refresh failure") {
			vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error('HTTP 400 {"error":"invalid_grant"}'));
			await storage.keys.get("anthropic", "disabled");
		} else {
			await disable(storage, 1);
		}
		const event = {
			provider: "anthropic",
			credentialId: 1,
			...IDENTITY,
			disabledCause: source === "manual disable" ? CAUSE : expect.stringContaining("invalid_grant"),
		};
		expect(events).toEqual([event]);
		expect(warn).toHaveBeenCalledWith("Auth credential disabled", event);
	});

	test("does not disable or emit after a transient network failure", async () => {
		const event = vi.fn();
		const storage = await open(event);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("fetch failed: ECONNRESET"));
		await expect(storage.keys.getWithCredential("anthropic", "transient")).rejects.toThrow("ECONNRESET");
		expect(event).not.toHaveBeenCalled();
		expect(storage.credentials.has("anthropic")).toBe(true);
	});

	test.each([
		{ registration: "constructor", async: false },
		{ registration: "constructor", async: true },
		{ registration: "subscriber", async: false },
		{ registration: "subscriber", async: true },
	])("isolates a failing $registration listener (async: $async)", async ({ registration, async: deferred }) => {
		const rejected = Promise.withResolvers<void>();
		const broken = vi.fn(
			deferred
				? async () => {
						await Promise.resolve();
						rejected.resolve();
						throw new Error("subscriber exploded");
					}
				: () => {
						throw new Error("subscriber exploded");
					},
		);
		const storage = await open(registration === "constructor" ? broken : undefined);
		if (registration === "subscriber") storage.credentials.onDisabled(broken);
		const tail = vi.fn();
		storage.credentials.onDisabled(tail);

		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);
		try {
			await disable(storage, 1);
			if (deferred) {
				await rejected.promise;
				await setImmediate();
			}
			expect(broken).toHaveBeenCalledTimes(1);
			expect(tail).toHaveBeenCalledWith(expect.objectContaining({ credentialId: 1, disabledCause: CAUSE }));
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.off("unhandledRejection", unhandled);
		}
	});

	test("runtime listeners coexist with the constructor handler and unsubscribe idempotently", async () => {
		const first = vi.fn();
		const storage = await open(first);
		const second = vi.fn();
		const last = vi.fn();
		const unsubscribe = storage.credentials.onDisabled(second);
		storage.credentials.onDisabled(last);
		await seed(storage, "openai");

		await disable(storage, 1);
		for (const listener of [first, second, last]) {
			expect(listener).toHaveBeenCalledWith(expect.objectContaining({ provider: "anthropic", credentialId: 1 }));
		}
		unsubscribe();
		unsubscribe();
		await disable(storage, 2, "openai");
		expect(second).toHaveBeenCalledTimes(1);
		for (const listener of [first, last]) {
			expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "openai", credentialId: 2 }));
		}
	});

	test("replays buffered events once and buffers again after all listeners unsubscribe", async () => {
		const storage = await open();
		await disable(storage, 1);
		const first = vi.fn();
		const second = vi.fn();
		const unsubscribeFirst = storage.credentials.onDisabled(first);
		const unsubscribeSecond = storage.credentials.onDisabled(second);
		await Promise.resolve();
		expect(first).toHaveBeenCalledWith(expect.objectContaining({ provider: "anthropic", disabledCause: CAUSE }));
		expect(second).not.toHaveBeenCalled();

		unsubscribeFirst();
		unsubscribeSecond();
		await seed(storage, "openai");
		await disable(storage, 2, "openai");
		const replayed = vi.fn();
		storage.credentials.onDisabled(replayed);
		await Promise.resolve();
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).not.toHaveBeenCalled();
		expect(replayed).toHaveBeenCalledTimes(1);
		expect(replayed).toHaveBeenCalledWith(expect.objectContaining({ provider: "openai", credentialId: 2 }));
	});
});
