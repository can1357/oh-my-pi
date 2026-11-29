import { spyOn } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";

export interface TestBroker extends AsyncDisposable {
	store: SqliteAuthCredentialStore;
	storage: AuthStorage;
	url: string;
}

/** A live auth broker over the SQLite store at `dbPath`, seeded by `seed`; dispose with `await using`. */
export async function startTestBroker(
	dbPath: string,
	token: string,
	seed?: (store: SqliteAuthCredentialStore) => Promise<unknown>,
): Promise<TestBroker> {
	const store = await SqliteAuthCredentialStore.open(dbPath);
	await seed?.(store);
	const storage = new AuthStorage(store);
	await storage.credentials.reload();
	const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [token], disableRefresher: true });
	return {
		store,
		storage,
		url: handle.url,
		async [Symbol.asyncDispose]() {
			await handle.close();
			storage.close();
			store.close();
		},
	};
}

/** Runs `run` with stdout captured; returns what it wrote. */
export async function captureStdout(run: () => Promise<unknown>): Promise<string> {
	let captured = "";
	const write = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		captured += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
		return true;
	});
	try {
		await run();
	} finally {
		write.mockRestore();
	}
	return captured;
}

/** Snapshots `keys` of `process.env`; the returned function restores them. */
export function saveEnv(keys: readonly string[]): () => void {
	const saved = keys.map(key => [key, process.env[key]] as const);
	return () => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}
