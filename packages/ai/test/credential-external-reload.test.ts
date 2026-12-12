import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
	type AuthCredential,
	type AuthCredentialStore,
	AuthStorage,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-ai/auth-storage";
import { seededAuthStore } from "./helpers/uai1";

function oauthRow(id: number): StoredAuthCredential {
	const credential: AuthCredential = {
		type: "oauth",
		access: `access-${id}`,
		refresh: `refresh-${id}`,
		expires: Date.now() + 60 * 60_000,
		accountId: `account-${id}`,
	};
	return { id, provider: "anthropic", credential, disabledCause: null };
}

interface ExternalStore {
	store: AuthCredentialStore;
	/** Simulates another process committing a credential row. */
	commitExternally: (row: StoredAuthCredential) => void;
	/** Simulates another process deleting a credential row. */
	removeExternally: (id: number) => void;
	/** Blocks written through the store, keyed `credentialId:blockScope`. */
	blocks: Map<string, number>;
}

function makeExternallyMutableStore(rows: StoredAuthCredential[]): ExternalStore {
	const blocks = new Map<string, number>();
	let externalCommitPending = false;
	const store = seededAuthStore(rows, {
		getCredentialBlock: (credentialId: number, _providerKey: string, blockScope: string) =>
			blocks.get(`${credentialId}:${blockScope}`),
		upsertCredentialBlock: block => {
			blocks.set(`${block.credentialId}:${block.blockScope}`, block.blockedUntilMs);
		},
		// Mirrors SqliteAuthCredentialStore: true exactly once per external commit.
		pollExternalChanges: () => {
			if (!externalCommitPending) return false;
			externalCommitPending = false;
			return true;
		},
		acknowledgeLocalChanges() {},
	});
	return {
		store,
		blocks,
		commitExternally: row => {
			rows.push(row);
			externalCommitPending = true;
		},
		removeExternally: id => {
			const at = rows.findIndex(row => row.id === id);
			if (at >= 0) rows.splice(at, 1);
			externalCommitPending = true;
		},
	};
}

describe("credential pool visibility across processes", () => {
	const storages: AuthStorage[] = [];
	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
	});

	const provider = "anthropic";
	const session = "session-1";
	const error = Object.assign(new Error("429 usage limit reached"), { status: 429 });

	async function setup(ids: number[] = [], options: ConstructorParameters<typeof AuthStorage>[1] = {}) {
		const db = makeExternallyMutableStore(ids.map(oauthRow));
		const list = spyOn(db.store, "listAuthCredentials");
		const storage = new AuthStorage(db.store, { configValueResolver: async value => value, ...options });
		storages.push(storage);
		await storage.credentials.reload();
		return {
			...db,
			storage,
			list,
			key: () => storage.keys.get(provider, session),
			rotate: () => storage.limits.rotate(provider, session, { error }),
		};
	}

	it("rotates onto an account another process added mid-session", async () => {
		const { key, rotate, commitExternally } = await setup([1]);
		expect(await key()).toBe("access-1"); // Pin the failing session to account 1.
		expect((await rotate()).switched).toBe(false);
		commitExternally(oauthRow(2));
		expect((await rotate()).switched).toBe(true);
		expect(await key()).toBe("access-2");
	});

	it.each<[string, (storage: AuthStorage) => Promise<string | undefined>]>([
		["key selection", storage => storage.keys.get(provider, session)],
		["non-refreshing discovery", async storage => storage.keys.peek(provider)],
		["OAuth access", async storage => (await storage.oauth.access(provider, session))?.accessToken],
	])("sees an externally added account through %s", async (_name, get) => {
		const { storage, commitExternally } = await setup();
		expect(await get(storage)).toBeUndefined();
		commitExternally(oauthRow(1));
		expect(await get(storage)).toBe("access-1");
	});

	it("makes a poll that arrives during another poll's reload wait for that reload", async () => {
		const { storage, commitExternally } = await setup([1, 2]);
		commitExternally(oauthRow(3));
		// Hold the first poll's reload at its yield point until the second poll had every chance to finish.
		const gate = Promise.withResolvers<void>();
		const prune = storage.credentials.pruneDuplicates.bind(storage.credentials);
		spyOn(storage.credentials, "pruneDuplicates").mockImplementation(async (name, entries) => {
			await gate.promise;
			return prune(name, entries);
		});

		const first = storage.credentials.poll();
		const second = storage.credentials.poll().then(() => storage.credentials.entries(provider).length);
		// setImmediate runs once every queued microtask ran: a second poll that does not wait has settled by then.
		const drained = Promise.withResolvers<void>();
		setImmediate(drained.resolve);
		await drained.promise;
		gate.resolve();

		expect(await first).toBe(true);
		expect(await second).toBe(3);
	});

	it("does not reload when no other process committed", async () => {
		const { list, rotate } = await setup([1, 2]);
		const afterInitialLoad = list.mock.calls.length;
		await rotate();
		// An unchanged store only reads PRAGMA data_version; it does not re-list.
		expect(list).toHaveBeenCalledTimes(afterInitialLoad);
	});

	it("does not blame a sibling when another process deletes the pinned account", async () => {
		const { key, rotate, removeExternally, blocks } = await setup([1, 2]);
		expect(await key()).toBe("access-1");
		removeExternally(1);
		expect((await rotate()).switched).toBe(false);
		expect([...blocks.keys()].filter(key => key.startsWith("2:"))).toEqual([]);
	});

	it("keeps a block on its own account after another process removes an earlier row", async () => {
		const { storage, removeExternally } = await setup([1, 2, 3], {
			usageProviderResolver: () => undefined,
			rankingStrategyResolver: () => undefined,
		});
		const limited = { retryAfterMs: 60 * 60_000, credentialId: 2 };
		expect((await storage.limits.markReached(provider, undefined, limited)).switched).toBe(true);
		removeExternally(1); // The pool shifts, but account 2's block must not shift to account 3.
		expect((await storage.limits.markReached(provider, undefined, limited)).switched).toBe(true);
		expect(await storage.keys.get(provider)).toBe("access-3");
	});
});
