import { Database } from "bun:sqlite";
import { expect, spyOn } from "bun:test";
import * as path from "node:path";
import { CredentialCipher, loadCredentialCipher } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth/sqlite-credential-store";
import type { AuthCredential } from "@oh-my-pi/pi-ai/auth/types";

// Isolated child: the production path runs against an in-memory stand-in for the OS vault.
const [root, scenario] = Bun.argv.slice(2);
if (!root) throw new Error("Missing test directory");
const dbPath = path.join(root, "agent.db");
using db = new Database(dbPath);
db.run("PRAGMA journal_mode = WAL");
db.run("CREATE TABLE peer_writes (phase TEXT)");
using peer = new Database(dbPath);
const ready = Promise.withResolvers<void>();
const resume = Promise.withResolvers<void>();
const current = Buffer.alloc(32, 7);
const next = Buffer.alloc(32, 8);
const login: AuthCredential = { type: "api_key", key: "test-key" };
let vaultValue = scenario === "create" ? null : current.toString("base64");
spyOn(Bun.secrets, "get").mockImplementation(async () => vaultValue);

const writeFromPeer = (phase: string) => peer.run("INSERT INTO peer_writes VALUES (?)", [phase]);
if (scenario === "create") {
	spyOn(Bun.secrets, "set").mockImplementation(async ({ value }) => {
		ready.resolve();
		await resume.promise;
		vaultValue = value;
	});
	const store = new SqliteAuthCredentialStore(db, { borrowConnection: true });
	const unlocking = store.unlock({ encrypt: true });
	try {
		await Promise.race([
			ready.promise,
			unlocking.then(() => {
				throw new Error("Unlock finished without reaching the vault");
			}),
		]);
		writeFromPeer("creating master key");
	} finally {
		resume.resolve();
		await unlocking;
	}
	await store.upsertAuthCredential("anthropic", login);
	const row = peer.query<{ data: string; salt: string }, []>("SELECT data, salt FROM auth_credentials").get();
	if (!vaultValue || !row) throw new Error("Credential or master key was not persisted");
	expect(JSON.parse(new CredentialCipher(Buffer.from(vaultValue, "base64")).open(row))).toEqual({ key: login.key });
	store.close();
} else if (scenario === "rekey") {
	const promote = Promise.withResolvers<void>();
	const rejectPromotion = Promise.withResolvers<void>();
	let failPromotion = true;
	spyOn(Bun.secrets, "set").mockImplementation(async ({ value }) => {
		if (failPromotion) {
			if (value === next.toString("base64")) {
				promote.resolve();
				await rejectPromotion.promise;
				throw new Error("vault promotion failed");
			}
			ready.resolve();
			await resume.promise;
		}
		vaultValue = value;
	});
	const store = new SqliteAuthCredentialStore(db, { borrowConnection: true });
	await store.unlock({ encrypt: true });
	await store.upsertAuthCredential("anthropic", login);
	db.run("CREATE TABLE user_secrets (id TEXT PRIMARY KEY, data TEXT NOT NULL, salt TEXT)");
	const namedSecret = new CredentialCipher(current).seal("named value");
	db.run("INSERT INTO user_secrets VALUES (?, ?, ?)", ["name", namedSecret.data, namedSecret.salt]);
	const failure = store.rekey(next).catch((error: unknown) => error);
	try {
		await Promise.race([ready.promise, promote.promise]);
		writeFromPeer("staging replacement key");
		resume.resolve();
		await promote.promise;
		writeFromPeer("promoting replacement key");
	} finally {
		resume.resolve();
		rejectPromotion.resolve();
		expect(await failure).toMatchObject({ message: "vault promotion failed" });
	}
	expect(store.listAuthCredentials("anthropic").map(row => row.credential)).toEqual([login]);
	const recovered = new SqliteAuthCredentialStore(peer, {
		borrowConnection: true,
		cipher: await loadCredentialCipher(),
	});
	expect(recovered.listAuthCredentials("anthropic").map(row => row.credential)).toEqual([login]);
	recovered.close();
	failPromotion = false;
	expect(await store.rekey(next)).toBe(0);
	expect(vaultValue).toBe(next.toString("base64"));
	expect(store.listAuthCredentials("anthropic").map(row => row.credential)).toEqual([login]);
	const row = peer.query<{ data: string; salt: string }, []>("SELECT data, salt FROM user_secrets").get();
	if (!row) throw new Error("Named secret was lost during key rotation");
	expect(new CredentialCipher(next).open(row)).toBe("named value");
	store.close();
} else {
	throw new Error(`Unknown scenario: ${scenario}`);
}
