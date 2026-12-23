import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Provider } from "@oh-my-pi/pi-ai";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { CredentialSources } from "@oh-my-pi/pi-ai/auth/sources";
import type {
	CredentialSource,
	OAuthCredential,
	SourcedCredential,
	SourcedOAuthCredential,
} from "@oh-my-pi/pi-ai/auth/types";
import { REMOTE_REFRESH_SENTINEL } from "@oh-my-pi/pi-ai/auth/types";
import { serializeCredential } from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { removeWithRetries } from "../../utils/src/temp";

const SOURCE_ID = "auth-sources-relend-test";
const PROVIDER: Provider = "unit-lent-relend";
const HOUR = 3_600_000;

function login(key: string, access: string): SourcedCredential {
	return { key, credential: { access, expires: Date.now() + HOUR, email: `${key}@example.com` } };
}

/** A login whose token stays valid for `ms`, to order tokens by expiry. */
function outliving(key: string, access: string, ms: number): SourcedCredential {
	return { key, credential: { access, expires: Date.now() + ms, email: `${key}@example.com` } };
}

/** A token a source's `fetch` answered with, as the row a refresh would save. */
function saved(credential: SourcedOAuthCredential): OAuthCredential {
	return { ...credential, type: "oauth", refresh: REMOTE_REFRESH_SENTINEL };
}

/** The credential `rows` lends under `key`, as a source's `fetch` answers it. */
function answerFor(rows: SourcedCredential[], key: string): SourcedOAuthCredential | null {
	return rows.find(entry => entry.key === key)?.credential ?? null;
}

/** A source that answers every listing with `rows` at once. */
function immediate(rows: SourcedCredential[]): CredentialSource {
	return { list: async () => rows, fetch: async key => answerFor(rows, key) };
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
			fetch: async key => answerFor(rows, key),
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

	test("a failed first listing keeps the logins it took over, and the next successful one still ends the takeover", async () => {
		sources.set(PROVIDER, immediate([outliving("a", "token-a", 2 * HOUR)]));
		await sources.sync();
		const [row] = sources.active(PROVIDER);

		// A CLI-backed source that is not ready fails its first listing and answers the next.
		let attempts = 0;
		const flaky: CredentialSource = {
			list: async () => {
				if (attempts++ === 0) throw new Error("cli not ready");
				return [outliving("a", "successor-token", HOUR / 2)];
			},
			fetch: async () => null,
		};
		sources.remove(PROVIDER);
		sources.set(PROVIDER, flaky);
		await sources.sync();
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["token-a"]);

		await sources.sync();
		// The takeover ends with the first successful listing, not with the first attempt.
		expect(sources.active(PROVIDER).map(lent => [lent.id, lent.credential.access])).toEqual([
			[row?.id, "successor-token"],
		]);
		expect(sources.lends(PROVIDER, "token-a")).toBe(false);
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

	test("a replaced source's late `null` answer to a refresh removes none of the logins its successor lends", async () => {
		const answer = Promise.withResolvers<null>();
		sources.set(PROVIDER, { list: async () => [login("a", "token-a")], fetch: () => answer.promise });
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		expect(row).toBeDefined();
		const refresh = sources.refetch(PROVIDER, row!.id, row!.credential).catch((error: Error) => error.message);

		// Session setup replaces the source while the refresh still waits for the old one.
		sources.remove(PROVIDER);
		sources.set(PROVIDER, immediate([login("a", "token-a")]));
		await sources.sync();

		// The old source's `null` no longer decides: the successor, which already listed, answers for the login.
		answer.resolve(null);
		expect(await refresh).toContain("holds no newer token");
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["token-a"]);
	});

	test("the relending source's first listing replaces a taken-over login even when its token expires earlier", async () => {
		sources.set(PROVIDER, immediate([outliving("a", "token-a", 2 * HOUR)]));
		await sources.sync();
		const [row] = sources.active(PROVIDER);

		const next = held([outliving("a", "successor-token", HOUR / 2)]);
		sources.remove(PROVIDER);
		sources.set(PROVIDER, next.source);
		next.release();
		await sources.sync();

		expect(sources.active(PROVIDER).map(lent => [lent.id, lent.credential.access])).toEqual([
			[row?.id, "successor-token"],
		]);
		expect(sources.lends(PROVIDER, "token-a")).toBe(false);
	});

	test("once the new source's first listing reconciled a taken-over login, a listing that carries the older token keeps the newer one", async () => {
		const listed = [outliving("a", "token-a-2", HOUR)];
		const source: CredentialSource = { list: async () => [...listed], fetch: async () => null };
		sources.set(PROVIDER, immediate([outliving("a", "token-a", 2 * HOUR)]));
		await sources.sync();
		sources.remove(PROVIDER);
		sources.set(PROVIDER, source);
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		expect(row?.credential.access).toBe("token-a-2");

		// A refresh saved a newer token; the next listing raced it and carries the older one.
		sources.update(row!.id, saved({ access: "token-a-3", expires: Date.now() + 2 * HOUR, email: "a@example.com" }));
		await sources.sync();
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["token-a-3"]);
	});

	test("a replaced source's late `null` answer inside the relend window removes none of the logins its successor took over", async () => {
		const answer = Promise.withResolvers<null>();
		let changes = 0;
		sources.onChange(() => {
			changes++;
		});
		const first = login("a", "token-a");
		sources.set(PROVIDER, { list: async () => [first], fetch: () => answer.promise });
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		expect(row).toBeDefined();
		const refresh = sources.refetch(PROVIDER, row!.id, row!.credential).catch((error: Error) => error.message);

		// Session setup replaces the source while the refresh still waits for the old one; the new one has not listed yet.
		const next = held([first]);
		sources.remove(PROVIDER);
		sources.set(PROVIDER, next.source);

		// The old source stopped lending the login, but it no longer speaks for the provider's logins: the
		// refresh is refused, the pool is not told the login is gone, and the successor's listing decides.
		answer.resolve(null);
		expect(await refresh).toContain("no longer lends it");
		expect(sources.active(PROVIDER).map(lent => lent.id)).toEqual([row?.id]);

		next.release();
		await sources.sync();
		expect(sources.active(PROVIDER).map(lent => lent.id)).toEqual([row?.id]);
		expect(changes).toBe(1);
	});

	test("a replaced source's late token answer during the relend window does not outlast the successor's first listing", async () => {
		const answer = Promise.withResolvers<SourcedOAuthCredential | null>();
		sources.set(PROVIDER, { list: async () => [outliving("a", "token-a", 2 * HOUR)], fetch: () => answer.promise });
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		const attempted = row!.credential;
		const expectedData = serializeCredential(PROVIDER, attempted)!.data;
		const refresh = sources.refetch(PROVIDER, row!.id, attempted);

		// A different source takes the provider over while the refresh still waits for the old one.
		const next = held([outliving("a", "successor-token", HOUR / 2)]);
		sources.remove(PROVIDER);
		sources.set(PROVIDER, next.source);

		// The old source's rotated token lands inside the window, before the successor listed.
		answer.resolve({ access: "old-source-rotated", expires: Date.now() + HOUR, email: "a@example.com" });
		const rotated = await refresh;
		expect(rotated.access).toBe("old-source-rotated");
		expect(sources.updateIfMatches(row!.id, expectedData, saved(rotated))).toBe(true);

		next.release();
		await sources.sync();
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["successor-token"]);
		expect(sources.lends(PROVIDER, "old-source-rotated")).toBe(false);
	});

	test("a replaced source's late token answer after the successor listed is replaced by the successor's own answer and saves nothing", async () => {
		const answer = Promise.withResolvers<SourcedOAuthCredential | null>();
		sources.set(PROVIDER, { list: async () => [outliving("a", "token-a", 2 * HOUR)], fetch: () => answer.promise });
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		const attempted = row!.credential;
		const expectedData = serializeCredential(PROVIDER, attempted)!.data;
		const refresh = sources.refetch(PROVIDER, row!.id, attempted);

		const next = held([outliving("a", "successor-token", HOUR / 2)]);
		sources.remove(PROVIDER);
		sources.set(PROVIDER, next.source);
		next.release();
		await sources.sync();

		// The old source's answer is the predecessor's; the refresh gets what the successor lends now.
		answer.resolve({ access: "old-source-rotated", expires: Date.now() + HOUR, email: "a@example.com" });
		const refreshed = await refresh;
		expect(refreshed.access).toBe("successor-token");
		// The row is the successor's already; a save against the predecessor's row data changes nothing.
		expect(sources.updateIfMatches(row!.id, expectedData, saved(refreshed))).toBe(false);
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["successor-token"]);
		expect(sources.lends(PROVIDER, "old-source-rotated")).toBe(false);
	});

	test("a replaced source's late token answer is replaced by the successor's once it listed the same token", async () => {
		const answer = Promise.withResolvers<SourcedOAuthCredential | null>();
		const first = login("a", "token-a");
		sources.set(PROVIDER, { list: async () => [first], fetch: () => answer.promise });
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		const attempted = row!.credential;
		const expectedData = serializeCredential(PROVIDER, attempted)!.data;
		const refresh = sources.refetch(PROVIDER, row!.id, attempted);

		// Another source takes the provider over and lists the very token the row holds.
		const next: CredentialSource = {
			list: async () => [first],
			fetch: async () => login("a", "successor-token-2").credential,
		};
		sources.remove(PROVIDER);
		sources.set(PROVIDER, next);
		await sources.sync();
		expect(sources.active(PROVIDER).map(lent => [lent.id, lent.credential.access])).toEqual([[row?.id, "token-a"]]);

		// The old source's answer names another login; the row is the successor's now.
		answer.resolve({ access: "old-source-rotated", expires: Date.now() + HOUR, email: "other@example.com" });
		const refreshed = await refresh;
		expect(refreshed.access).toBe("successor-token-2");
		expect(sources.updateIfMatches(row!.id, expectedData, saved(refreshed))).toBe(true);
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["successor-token-2"]);
		expect(sources.lends(PROVIDER, "old-source-rotated")).toBe(false);
	});

	test("a replaced source's late answer is replaced by `null` from the successor once it listed", async () => {
		const answer = Promise.withResolvers<SourcedOAuthCredential | null>();
		sources.set(PROVIDER, { list: async () => [login("a", "token-a")], fetch: () => answer.promise });
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		const refresh = sources.refetch(PROVIDER, row!.id, row!.credential).catch((error: Error) => error.message);

		// The successor listed the login, then stops lending it when asked.
		const next: CredentialSource = { list: async () => [login("a", "token-a")], fetch: async () => null };
		sources.remove(PROVIDER);
		sources.set(PROVIDER, next);
		await sources.sync();

		answer.resolve({ access: "old-source-rotated", expires: Date.now() + HOUR, email: "a@example.com" });
		expect(await refresh).toContain("no longer lends it");
		expect(sources.active(PROVIDER)).toHaveLength(0);
	});

	test("a replaced source's late token answer is replaced by the current lender's after a second handoff", async () => {
		const answer = Promise.withResolvers<SourcedOAuthCredential | null>();
		const first = login("a", "token-a");
		sources.set(PROVIDER, { list: async () => [first], fetch: () => answer.promise });
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		const attempted = row!.credential;
		const expectedData = serializeCredential(PROVIDER, attempted)!.data;
		const refresh = sources.refetch(PROVIDER, row!.id, attempted);

		// A second source lists the same token; a third takes over and has not listed yet.
		sources.set(PROVIDER, immediate([first]));
		await sources.sync();
		const third = held([first]);
		sources.remove(PROVIDER);
		sources.set(PROVIDER, {
			list: third.source.list,
			fetch: async () => login("a", "current-lender-token").credential,
		});

		answer.resolve({ access: "stale-rotated", expires: Date.now() + HOUR, email: "other@example.com" });
		const refreshed = await refresh;
		expect(refreshed.access).toBe("current-lender-token");
		expect(sources.updateIfMatches(row!.id, expectedData, saved(refreshed))).toBe(true);
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["current-lender-token"]);
		expect(sources.lends(PROVIDER, "stale-rotated")).toBe(false);
		third.release();
		await sources.sync();
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["token-a"]);
	});

	test("a second replacement by another source while the successor's answer is waited for refuses the refresh", async () => {
		const answer = Promise.withResolvers<SourcedOAuthCredential | null>();
		const successors = Promise.withResolvers<SourcedOAuthCredential | null>();
		const first = login("a", "token-a");
		sources.set(PROVIDER, { list: async () => [first], fetch: () => answer.promise });
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		const attempted = row!.credential;
		const refresh = sources.refetch(PROVIDER, row!.id, attempted).catch((error: Error) => error.message);

		// A second source takes over and lists the same token; the first one's late answer sends the refresh to it.
		sources.remove(PROVIDER);
		sources.set(PROVIDER, { list: async () => [first], fetch: () => successors.promise });
		await sources.sync();
		answer.resolve({ access: "old-rotated", expires: Date.now() + HOUR, email: "a@example.com" });
		await settle();

		// A third source takes over and lists while the second one's answer is still waited for.
		sources.remove(PROVIDER);
		sources.set(PROVIDER, immediate([first]));
		await sources.sync();
		successors.resolve({ access: "second-rotated", expires: Date.now() + HOUR, email: "a@example.com" });
		expect(await refresh).toContain("replaced while this refresh waited");
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["token-a"]);
		expect(sources.lends(PROVIDER, "second-rotated")).toBe(false);
	});

	test("a refresh answered by a source lent again in the same turn still gets its token", async () => {
		const answer = Promise.withResolvers<SourcedOAuthCredential | null>();
		// Each listing reads the source again; the same token comes back under a later expiry.
		const first = outliving("a", "token-a", HOUR);
		const relisted = outliving("a", "token-a", 2 * HOUR);
		let listings = 0;
		const source: CredentialSource = {
			list: async () => [listings++ === 0 ? first : relisted],
			fetch: () => answer.promise,
		};
		sources.set(PROVIDER, source);
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		const refresh = sources.refetch(PROVIDER, row!.id, row!.credential);

		// Session setup withdraws and lends the same source again; its listing lands before the answer.
		sources.remove(PROVIDER);
		sources.set(PROVIDER, source);
		await sources.sync();
		expect(sources.active(PROVIDER).map(lent => lent.credential.expires)).toEqual([relisted.credential.expires]);

		answer.resolve({ access: "token-a-2", expires: Date.now() + HOUR, email: "a@example.com" });
		expect((await refresh).access).toBe("token-a-2");
	});

	test("a refresh answered by a source lent again in the same turn still gets its token when its new listing already lent that token", async () => {
		const answer = Promise.withResolvers<SourcedOAuthCredential | null>();
		const first = outliving("a", "token-a", HOUR);
		const rotated = outliving("a", "token-a-2", HOUR);
		let listings = 0;
		const source: CredentialSource = {
			list: async () => [listings++ === 0 ? first : rotated],
			fetch: () => answer.promise,
		};
		sources.set(PROVIDER, source);
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		const refresh = sources.refetch(PROVIDER, row!.id, row!.credential);

		// Session setup lends the same source again; its listing already sees the rotated token.
		sources.remove(PROVIDER);
		sources.set(PROVIDER, source);
		await sources.sync();
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["token-a-2"]);

		answer.resolve(rotated.credential);
		expect((await refresh).access).toBe("token-a-2");
	});

	test("a refresh answered by a source lent again in the same turn is refused when its new listing lends another token than the answer", async () => {
		const answer = Promise.withResolvers<SourcedOAuthCredential | null>();
		const first = outliving("a", "token-a", HOUR);
		const relisted = outliving("a", "token-a-2", HOUR);
		let listings = 0;
		const source: CredentialSource = {
			list: async () => [listings++ === 0 ? first : relisted],
			fetch: () => answer.promise,
		};
		sources.set(PROVIDER, source);
		await sources.sync();
		const [row] = sources.active(PROVIDER);
		const refresh = sources.refetch(PROVIDER, row!.id, row!.credential).catch((error: Error) => error.message);

		// Session setup lends the same source again; its listing lends a token the waiting answer does not carry.
		sources.remove(PROVIDER);
		sources.set(PROVIDER, source);
		await sources.sync();
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["token-a-2"]);

		// The row is the relisting's; an answer naming a third token speaks for neither and is refused.
		answer.resolve({ access: "token-a-3", expires: Date.now() + HOUR, email: "a@example.com" });
		expect(await refresh).toContain("replaced while this refresh waited");
		expect(sources.active(PROVIDER).map(lent => lent.credential.access)).toEqual(["token-a-2"]);
		expect(sources.lends(PROVIDER, "token-a-3")).toBe(false);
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
		const refresh = sources.refetch(PROVIDER, row!.id, row!.credential).catch((error: Error) => error.message);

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

	test("a forced refresh answered after the same source was lent again still gets its token", async () => {
		registerLentProvider();
		const asked = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<SourcedOAuthCredential | null>();
		const source: CredentialSource = {
			list: async () => [login("a", "lent-token")],
			fetch: () => {
				asked.resolve();
				return answer.promise;
			},
		};
		authStorage.credentials.setSource(PROVIDER, source);
		await authStorage.credentials.reload();
		const [row] = authStorage.credentials.list(PROVIDER);
		// A provider 401 forces a refresh, which names the tokens to replace with an `expires: 0` copy of the row.
		const forced = authStorage.oauth.accessById(PROVIDER, row!.id, { forceRefresh: true });
		await asked.promise;

		// Session setup lends the same source again while the forced refresh still waits on it.
		authStorage.credentials.removeSource(PROVIDER);
		authStorage.credentials.setSource(PROVIDER, source);
		await settle();
		await authStorage.credentials.reload();

		answer.resolve({ access: "lent-token-2", expires: Date.now() + HOUR, email: "a@example.com" });
		expect(await forced).toMatchObject({ ok: true, accessToken: "lent-token-2" });
		expect(authStorage.credentials.list(PROVIDER)[0]?.credential).toMatchObject({ access: "lent-token-2" });
	});
});
