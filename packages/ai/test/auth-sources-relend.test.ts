import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Provider } from "@oh-my-pi/pi-ai";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { CredentialSources } from "@oh-my-pi/pi-ai/auth/sources";
import type { CredentialSource, SourcedCredential } from "@oh-my-pi/pi-ai/auth/types";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { removeWithRetries } from "../../utils/src/temp";

const SOURCE_ID = "auth-sources-relend-test";
const PROVIDER = "unit-lent-relend";
const HOUR = 3_600_000;

function login(key: string, access: string): SourcedCredential {
	return { key, credential: { access, expires: Date.now() + HOUR, email: `${key}@example.com` } };
}

/** A source that answers every listing with `rows` at once. */
function immediate(rows: SourcedCredential[]): CredentialSource {
	return { list: async () => rows, fetch: async () => null };
}

/** A source whose first listing waits for `release()`, like a CLI-backed source under load. */
function held(rows: SourcedCredential[]): { source: CredentialSource; release: () => void } {
	const gate = Promise.withResolvers<void>();
	return {
		source: {
			async list() {
				await gate.promise;
				return rows;
			},
			fetch: async () => null,
		},
		release: () => gate.resolve(),
	};
}

/** Run after every microtask the code under test queued. */
const settle = () => Bun.sleep(0);

describe("CredentialSources relend", () => {
	let sources: CredentialSources;

	beforeEach(() => {
		sources = new CredentialSources();
	});

	afterEach(() => {
		sources.close();
	});

	test("keeps a provider's logins when its source is withdrawn and lent again in one turn", async () => {
		sources.set(PROVIDER, immediate([login("a", "token-a")]));
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		expect(row?.credential.access).toBe("token-a");

		const next = held([login("a", "token-a")]);
		sources.remove(PROVIDER);
		sources.set(PROVIDER, next.source);
		// Session setup withdraws and lends again back to back; the new source has not listed yet.
		expect(sources.active(PROVIDER).map(lent => lent.id)).toEqual([row?.id]);
		expect(sources.lends(PROVIDER, "token-a")).toBe(true);

		next.release();
		await sources.sync();
		expect(sources.active(PROVIDER).map(lent => lent.id)).toEqual([row?.id]);
	});

	test("a withdrawal with no relend drops the logins", async () => {
		let changes = 0;
		sources.onChange(() => {
			changes++;
		});
		sources.set(PROVIDER, immediate([login("a", "token-a")]));
		await sources.sync();
		expect(changes).toBe(1);

		sources.remove(PROVIDER);
		await settle();
		expect(sources.active(PROVIDER)).toHaveLength(0);
		expect([...sources.providers()]).not.toContain(PROVIDER);
		expect(changes).toBe(2);
	});

	test("the relending source's first listing reconciles the logins it took over", async () => {
		sources.set(PROVIDER, immediate([login("a", "token-a"), login("b", "token-b")]));
		await sources.sync();
		const keptId = sources.active(PROVIDER).find(lent => lent.key === "b")?.id;

		const next = held([login("b", "token-b-2"), login("c", "token-c")]);
		sources.remove(PROVIDER);
		sources.set(PROVIDER, next.source);
		next.release();
		await sources.sync();

		const active = sources.active(PROVIDER);
		expect(active.map(lent => lent.key).sort()).toEqual(["b", "c"]);
		expect(active.find(lent => lent.key === "b")?.credential.access).toBe("token-b-2");
		expect(active.find(lent => lent.key === "b")?.id).toBe(keptId);
	});

	test("a failed first listing keeps the logins it took over", async () => {
		sources.set(PROVIDER, immediate([login("a", "token-a")]));
		await sources.sync();

		const failing: CredentialSource = {
			list: async () => {
				throw new Error("cli not ready");
			},
			fetch: async () => null,
		};
		sources.remove(PROVIDER);
		sources.set(PROVIDER, failing);
		await sources.sync();

		expect(sources.active(PROVIDER).map(lent => lent.key)).toEqual(["a"]);
	});

	test("a login hidden before the relend stays hidden until the new source lends another token", async () => {
		sources.set(PROVIDER, immediate([login("a", "token-a")]));
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		expect(sources.retire(row!.id)).toBe(true);

		const sameToken = held([login("a", "token-a")]);
		sources.remove(PROVIDER);
		sources.set(PROVIDER, sameToken.source);
		sameToken.release();
		await sources.sync();
		expect(sources.active(PROVIDER)).toHaveLength(0);

		sources.set(PROVIDER, immediate([login("a", "token-a-2")]));
		await sources.sync();
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["token-a-2"]);
	});

	test("a replaced source's late answer to a refresh removes none of the logins its successor lends", async () => {
		const answer = Promise.withResolvers<null>();
		sources.set(PROVIDER, { list: async () => [login("a", "token-a")], fetch: () => answer.promise });
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		expect(row).toBeDefined();
		const refresh = sources
			.refetch(PROVIDER as Provider, row!.id, row!.credential)
			.catch((error: Error) => error.message);

		// Session setup replaces the source while the refresh still waits for the old one.
		sources.remove(PROVIDER);
		sources.set(PROVIDER, immediate([login("a", "token-a")]));
		await sources.sync();

		answer.resolve(null);
		expect(await refresh).toContain("no longer lends it");
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["token-a"]);
	});

	test("a source that stops lending a login while it is still the provider's lender removes it", async () => {
		const answer = Promise.withResolvers<null>();
		let changes = 0;
		sources.onChange(() => {
			changes++;
		});
		sources.set(PROVIDER, { list: async () => [login("a", "token-a")], fetch: () => answer.promise });
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		expect(row).toBeDefined();
		const refresh = sources
			.refetch(PROVIDER as Provider, row!.id, row!.credential)
			.catch((error: Error) => error.message);

		answer.resolve(null);
		expect(await refresh).toContain("no longer lends it");
		expect(sources.active(PROVIDER)).toHaveLength(0);
		// The lender stays registered; the login is gone by id, not merely hidden.
		expect([...sources.providers()]).toContain(PROVIDER);
		expect(sources.retire(row!.id)).toBe(false);
		expect(changes).toBe(2);
	});

	test("a source lent again for the same provider keeps its logins until the new listing", async () => {
		sources.set(PROVIDER, immediate([login("a", "token-a")]));
		await sources.sync();

		const next = held([login("a", "token-a")]);
		sources.set(PROVIDER, next.source);
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["token-a"]);

		next.release();
		await sources.sync();
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["token-a"]);
	});
});

describe("AuthStorage lent sources", () => {
	let tempDir = "";
	let store: SqliteAuthCredentialStore;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-auth-sources-relend-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		authStorage = new AuthStorage(store);
	});

	afterEach(async () => {
		oauthUtils.unregisterOAuthProviders(SOURCE_ID);
		authStorage.close();
		store.close();
		await removeWithRetries(tempDir);
	});

	/** An OAuth provider whose only login is the lent one; a stored grant is never needed. */
	function registerLentProvider(): void {
		oauthUtils.registerOAuthProvider({
			id: PROVIDER,
			name: PROVIDER,
			sourceId: SOURCE_ID,
			async login() {
				return { access: "unused", refresh: "unused", expires: 0 };
			},
			refreshToken: async () => {
				throw new Error("a lent login never exchanges a token");
			},
			getApiKey: credentials => credentials.access,
		});
	}

	test("a provider's lent login stays in the pool while session setup withdraws and lends its source again", async () => {
		authStorage.credentials.setSource(PROVIDER, immediate([login("a", "lent-token")]));
		await authStorage.credentials.reload();
		const [row] = authStorage.credentials.list(PROVIDER);
		expect(row?.credential).toMatchObject({ type: "oauth", access: "lent-token" });

		const next = held([login("a", "lent-token")]);
		authStorage.credentials.removeSource(PROVIDER);
		authStorage.credentials.setSource(PROVIDER, next.source);
		await settle();
		await authStorage.credentials.reload();

		expect(authStorage.credentials.has(PROVIDER)).toBe(true);
		expect(authStorage.credentials.list(PROVIDER).map(lent => lent.id)).toEqual([row?.id]);
		expect(authStorage.credentials.getOAuth(PROVIDER)?.access).toBe("lent-token");

		next.release();
		await settle();
		await authStorage.credentials.reload();
		expect(authStorage.credentials.list(PROVIDER).map(lent => lent.id)).toEqual([row?.id]);
	});

	test("a turn started during the relend still gets the provider's key", async () => {
		registerLentProvider();
		authStorage.credentials.setSource(PROVIDER, immediate([login("a", "lent-token")]));
		await authStorage.credentials.reload();
		expect(await authStorage.keys.get(PROVIDER)).toBe("lent-token");

		const next = held([login("a", "lent-token")]);
		authStorage.credentials.removeSource(PROVIDER);
		authStorage.credentials.setSource(PROVIDER, next.source);
		await settle();

		expect(await authStorage.keys.get(PROVIDER)).toBe("lent-token");
		next.release();
	});
});
