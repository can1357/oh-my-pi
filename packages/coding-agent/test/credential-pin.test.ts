import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AuthStorage, SqliteAuthCredentialStore } from "../src/session/auth-storage";
import {
	credentialPinHash,
	recordCredentialPin,
	recordCredentialUnpin,
	seedCredentialPins,
} from "../src/session/credential-pin";
import { SessionManager } from "../src/session/session-manager";

const ANTHROPIC_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
const savedEnv: Partial<Record<(typeof ANTHROPIC_ENV)[number], string | undefined>> = {};

function mintOAuthCredential(suffix: string, extra?: { orgId?: string }) {
	return {
		type: "oauth" as const,
		access: `access-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: Date.now() + 60_000,
		accountId: `account-${suffix}`,
		email: `${suffix}@example.com`,
		...extra,
	};
}

function assistantMessage(provider: string, timestamp: number) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "hi" }],
		api: "anthropic-messages",
		provider,
		model: "claude-test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp,
	};
}

describe("credential pins", () => {
	let tempDir: TempDir;
	let storage: AuthStorage;

	beforeEach(async () => {
		for (const key of ANTHROPIC_ENV) {
			savedEnv[key] = process.env[key];
			delete process.env[key];
		}
		tempDir = TempDir.createSync("pi-credential-pin-");
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		await store.saveOAuth("anthropic", mintOAuthCredential("a"));
		await store.saveOAuth("anthropic", mintOAuthCredential("b"));
		storage = new AuthStorage(store);
		await storage.credentials.reload();
	});

	afterEach(() => {
		for (const key of ANTHROPIC_ENV) {
			const value = savedEnv[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		tempDir[Symbol.dispose]();
	});

	test("pin entries survive a session reload and the latest pin per provider wins", async () => {
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		manager.appendMessage(assistantMessage("anthropic", Date.now()));
		manager.appendCredentialPin("anthropic", "hash-old");
		manager.appendCredentialPin("openai-codex", "hash-codex");
		manager.appendCredentialPin("anthropic", "hash-new");
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("expected a persisted session file");

		const reopened = await SessionManager.open(file);
		const pins = reopened.getCredentialPins();
		expect(pins.get("anthropic")?.hash).toBe("hash-new");
		expect(pins.get("openai-codex")?.hash).toBe("hash-codex");
	});

	test("later assistant turns advance the pin's effective last-use; other providers and new pins do not", () => {
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		const pinId = manager.appendCredentialPin("anthropic", "hash-a");
		const pinnedAt = new Date(manager.getEntry(pinId)!.timestamp).getTime();

		// Long session on one account: no new pin entries, only assistant turns.
		const lastTurnAt = pinnedAt + 3 * 60 * 60 * 1000;
		manager.appendMessage(assistantMessage("anthropic", pinnedAt + 60_000));
		manager.appendMessage(assistantMessage("anthropic", lastTurnAt));
		expect(manager.getCredentialPins().get("anthropic")?.lastUsedAt).toBe(lastTurnAt);

		// A different provider's turn never advances this provider's pin.
		manager.appendMessage(assistantMessage("openai-codex", lastTurnAt + 60_000));
		expect(manager.getCredentialPins().get("anthropic")?.lastUsedAt).toBe(lastTurnAt);

		// An account change re-bases last-use at the new pin.
		const newPinId = manager.appendCredentialPin("anthropic", "hash-b");
		const newPinnedAt = new Date(manager.getEntry(newPinId)!.timestamp).getTime();
		expect(manager.getCredentialPins().get("anthropic")?.lastUsedAt).toBe(newPinnedAt);
	});

	test("pins are org-scoped: the same account in two orgs re-pins the matching org credential", async () => {
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		await store.saveOAuth("anthropic", mintOAuthCredential("x", { orgId: "org-1" }));
		await store.saveOAuth("anthropic", mintOAuthCredential("x", { orgId: "org-2" }));
		const orgStorage = new AuthStorage(store);
		await orgStorage.credentials.reload();

		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		const sessionId = manager.getSessionId();
		const identity = { accountId: "account-x", email: "x@example.com" };
		const orgTwoHash = credentialPinHash("anthropic", { ...identity, orgId: "org-2" });
		if (!orgTwoHash) throw new Error("expected a pin hash");
		expect(orgTwoHash).not.toBe(credentialPinHash("anthropic", { ...identity, orgId: "org-1" }));
		manager.appendCredentialPin("anthropic", orgTwoHash);

		seedCredentialPins(orgStorage, manager, sessionId);

		const active = orgStorage.oauth.accounts("anthropic", sessionId).find(account => account.active);
		expect(active?.orgId).toBe("org-2");
	});

	test.each([
		["fresh process", "b", undefined, 0, "account-b"],
		["different live account", "b", "account-a", 0, "account-a"],
		["older sticky for same account", "b", "account-b", -600_000, "account-b"],
		["newer sticky for same account", "b", "account-b", 60_000, "account-b"],
		["removed account", "gone", undefined, 0, undefined],
	] as const)("seeds a file pin: %s", (_name, pinned, sticky, delta, expected) => {
		const manager = SessionManager.inMemory();
		const sessionId = manager.getSessionId();
		const getAccounts = () => storage.oauth.accounts("anthropic", sessionId);
		const hash = credentialPinHash("anthropic", { accountId: `account-${pinned}`, email: `${pinned}@example.com` });
		manager.appendCredentialPin("anthropic", hash!);
		const pinTime = manager.getCredentialPins().get("anthropic")!.lastUsedAt;
		if (sticky) {
			const account = getAccounts().find(candidate => candidate.accountId === sticky);
			const info = sticky === "account-b" ? { restoredAtMs: pinTime + delta } : undefined;
			storage.sessions.pin("anthropic", sessionId, account!.credentialId, info);
		}
		expect(getAccounts().find(account => account.active)?.accountId).toBe(sticky);
		seedCredentialPins(storage, manager, sessionId);
		const active = getAccounts().find(account => account.active);
		expect(active?.accountId).toBe(expected);
		if (sticky === "account-b") expect(active?.lastUsedAtMs).toBe(pinTime + Math.max(0, delta));
	});

	test("recording appends the serving account's hash once and dedupes repeats", () => {
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		const sessionId = manager.getSessionId();
		const accounts = storage.oauth.accounts("anthropic", sessionId);
		const accountA = accounts.find(account => account.accountId === "account-a");
		storage.sessions.pin("anthropic", sessionId, accountA!.credentialId);

		recordCredentialPin(storage, manager, sessionId, "anthropic");
		recordCredentialPin(storage, manager, sessionId, "anthropic");

		const entries = manager.getBranch().filter(entry => entry.type === "credential_pin");
		expect(entries).toHaveLength(1);
		const identity = storage.oauth.identity("anthropic", sessionId);
		expect(manager.getCredentialPins().get("anthropic")?.hash).toBe(credentialPinHash("anthropic", identity!));
	});

	test("an explicit pin is restored as explicit from the session file; unpinning records it as automatic", async () => {
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		manager.appendMessage(assistantMessage("anthropic", Date.now()));
		const sessionId = manager.getSessionId();
		const accountB = storage.oauth.accounts("anthropic", sessionId).find(a => a.accountId === "account-b")!;
		storage.sessions.pin("anthropic", sessionId, accountB.credentialId, { restoredAtMs: Date.now() });
		recordCredentialPin(storage, manager, sessionId, "anthropic");
		// Same account, now chosen by the user: a new entry records the explicitness change.
		storage.sessions.pin("anthropic", sessionId, accountB.credentialId);
		recordCredentialPin(storage, manager, sessionId, "anthropic");
		expect(manager.getBranch().filter(entry => entry.type === "credential_pin")).toHaveLength(2);
		await manager.flush();

		// A fresh process (no live sticky) resumes the file hours later.
		const reopened = await SessionManager.open(manager.getSessionFile()!);
		const resumedStore = new SqliteAuthCredentialStore(new Database(":memory:"));
		await resumedStore.saveOAuth("anthropic", mintOAuthCredential("a"));
		await resumedStore.saveOAuth("anthropic", mintOAuthCredential("b"));
		const resumed = new AuthStorage(resumedStore);
		await resumed.credentials.reload();
		seedCredentialPins(resumed, reopened, sessionId);
		expect(resumed.sessions.sticky?.("anthropic", sessionId)?.explicit).toBe(true);
		expect(resumed.oauth.identity("anthropic", sessionId)?.accountId).toBe("account-b");

		// Unpinning records the account as automatic again, so a later resume does not re-pin it.
		recordCredentialUnpin(reopened, "anthropic");
		expect(reopened.getCredentialPins().get("anthropic")).toMatchObject({
			hash: expect.any(String),
			explicit: false,
		});
	});
});
