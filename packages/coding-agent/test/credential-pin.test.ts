import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolveCredentialIdentityKey } from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	HybridAuthCredentialStore,
	RemoteAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import {
	clearChatGPTRegistration,
	saveChatGPTRegistration,
	selectChatGPTRegistration,
} from "@oh-my-pi/pi-ai/oauth/openai-chatgpt-state";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createAgentSession } from "../src/sdk";
import { AuthStorage, SqliteAuthCredentialStore } from "../src/session/auth-storage";
import {
	captureRegistrationPins,
	credentialPinHash,
	recordCredentialPin,
	seedCredentialPins,
} from "../src/session/credential-pin";
import { SessionManager } from "../src/session/session-manager";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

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
	test("forks an ordinary broker-only conversation on a store without local registration bindings", async () => {
		const broker = startAuthBroker({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: ["test"],
			disableRefresher: true,
		});
		let auth: AuthStorage | undefined;
		try {
			const client = new AuthBrokerClient({ url: broker.url, token: "test" });
			const initial = await client.fetchSnapshot();
			if (initial.status !== 200) throw new Error("Expected a broker snapshot");
			auth = new AuthStorage(
				new RemoteAuthCredentialStore({ client, initialSnapshot: initial.snapshot, streamSnapshots: false }),
			);
			await auth.credentials.reload();
			const manager = SessionManager.create(tempDir.path(), tempDir.join("ordinary"));
			manager.appendModelChange("anthropic/claude-sonnet-4-5");
			manager.appendMessage({ role: "user", content: "keep this", timestamp: Date.now() });
			const reply = manager.appendMessage(assistantMessage("anthropic", Date.now()));
			await manager.flush();
			const { session } = await createAgentSession({
				...bareSessionOptions(),
				authStorage: auth,
				agentDir: tempDir.path(),
				cwd: tempDir.path(),
				sessionManager: manager,
			});
			try {
				const original = session.sessionFile;
				expect(await session.fork(reply)).toBe(true);
				expect(session.sessionFile).toBeDefined();
				expect(session.sessionFile).not.toBe(original);
				expect(session.sessionManager.getBranch()).toContainEqual(
					expect.objectContaining({ type: "message", message: expect.objectContaining({ content: "keep this" }) }),
				);
			} finally {
				await session.dispose();
			}
		} finally {
			auth?.close();
			await broker.close();
			storage.close();
		}
	});

	test.each([true, false])(
		"restores a ChatGPT registration through a fresh hybrid cache (available=%s)",
		async available => {
			const provider = "openai-chatgpt";
			const model = `${provider}/gpt-6.2-sol`;
			const previousAgentDir = getAgentDir();
			setAgentDir(tempDir.path());
			const a = {
				type: "oauth" as const,
				access: "access-a",
				refresh: "refresh-a",
				expires: Date.now() + 3_600_000,
				issuer: "https://auth.openai.com",
				subject: "same-subject",
				clientId: "client-a",
				email: "same@example.com",
			};
			const b = { ...a, access: "access-b", refresh: "refresh-b", clientId: "client-b" };
			const brokerStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
			const broker = startAuthBroker({
				storage: brokerStorage,
				bind: "127.0.0.1:0",
				bearerTokens: ["test"],
				disableRefresher: true,
			});
			const openClient = async (database: string) => {
				const client = new AuthBrokerClient({ url: broker.url, token: "test" });
				const snapshot = await client.fetchSnapshot();
				if (snapshot.status !== 200) throw new Error("broker returned no snapshot");
				const local = await SqliteAuthCredentialStore.open(tempDir.join(database));
				const auth = new AuthStorage(
					new HybridAuthCredentialStore({
						broker: new RemoteAuthCredentialStore({
							client,
							initialSnapshot: snapshot.snapshot,
							streamSnapshots: false,
						}),
						local,
					}),
				);
				await auth.credentials.reload();
				return { auth, local };
			};
			let first: { auth: AuthStorage; local: SqliteAuthCredentialStore } | undefined;
			let reopened: { auth: AuthStorage; local: SqliteAuthCredentialStore } | undefined;
			try {
				await saveChatGPTRegistration(a);
				await saveChatGPTRegistration(b);
				await selectChatGPTRegistration(a);
				first = await openClient("agent.db");
				await first.local.saveOAuth(provider, a);
				await first.local.saveOAuth(provider, b);
				await first.auth.credentials.reload();
				const manager = SessionManager.create(tempDir.path(), tempDir.path());
				const sessionId = manager.getSessionId();
				expect((await first.auth.oauth.access(provider, sessionId))?.accessToken).toBe("access-a");
				const noPin = SessionManager.create(tempDir.path(), tempDir.path());
				const noPinReply = noPin.appendMessage(assistantMessage(provider, Date.now()));
				noPin.createBranchedSession(noPinReply, {
					trigger: "fork",
					registrationPins: captureRegistrationPins(first.auth, sessionId),
				});
				const noPinFile = noPin.getSessionFile()!;
				await noPin.close();
				manager.appendModelChange(model);
				manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
				manager.appendMessage(assistantMessage(provider, Date.now()));
				recordCredentialPin(first.auth, manager, sessionId, provider);
				await manager.flush();
				const file = manager.getSessionFile()!;
				const text = await Bun.file(file).text();
				expect(text).not.toContain("same@example.com");
				expect(text).not.toContain("client-a");
				expect(text).not.toContain("access-a");
				first.auth.close();
				first = undefined;
				await selectChatGPTRegistration(b);
				// Use a clean local cache to prove the transcript restores the pin on SDK startup.
				const client = await openClient("resumed.db");
				reopened = client;
				if (available) await reopened.local.saveOAuth(provider, a);
				await reopened.local.saveOAuth(provider, b);
				await reopened.auth.credentials.reload();
				const resumed = await SessionManager.open(file);
				const noPinFork = await SessionManager.open(noPinFile);
				seedCredentialPins(reopened.auth, noPinFork, noPinFork.getSessionId());
				expect((await reopened.auth.oauth.access(provider, noPinFork.getSessionId()))?.accessToken).toBe(
					available ? "access-a" : undefined,
				);
				await noPinFork.close();
				// The first assistant reply precedes its pin in the journal. Cutting
				// there must retain A's binding even after B becomes the default.
				const cut = await SessionManager.open(file);
				const reply = cut.getBranch().find(entry => entry.type === "message" && entry.message.role === "assistant");
				if (!reply) throw new Error("Expected an assistant reply");
				cut.createBranchedSession(reply.id, { trigger: "fork" });
				const forkId = cut.getSessionId();
				const forkFile = cut.getSessionFile()!;
				seedCredentialPins(reopened.auth, cut, forkId);
				expect((await reopened.auth.oauth.access(provider, forkId))?.accessToken).toBe(
					available ? "access-a" : undefined,
				);
				const forkClient = await openClient("fork-reopened.db");
				try {
					if (available) await forkClient.local.saveOAuth(provider, a);
					await forkClient.local.saveOAuth(provider, b);
					await forkClient.auth.credentials.reload();
					const reopenedFork = await SessionManager.open(forkFile);
					seedCredentialPins(forkClient.auth, reopenedFork, forkId);
					expect((await forkClient.auth.oauth.access(provider, forkId))?.accessToken).toBe(
						available ? "access-a" : undefined,
					);
					await reopenedFork.close();
				} finally {
					forkClient.auth.close();
					await cut.close();
				}
				expect(reopened.auth.oauth.accounts(provider, sessionId).find(account => account.active)?.pinned).toBe(
					false,
				);
				expect((await reopened.auth.oauth.access(provider, "new-conversation"))?.accessToken).toBe("access-b");
				const legacy = SessionManager.inMemory();
				legacy.appendCredentialPin(provider, credentialPinHash(provider, { email: a.email })!);
				seedCredentialPins(reopened.auth, legacy, legacy.getSessionId());
				expect(await reopened.auth.oauth.access(provider, legacy.getSessionId())).toBeUndefined();
				const restrictedId = "restricted-resume";
				const lease = reopened.auth.sessions.restrict(provider, restrictedId, [
					resolveCredentialIdentityKey(provider, b)!,
				]);
				seedCredentialPins(reopened.auth, resumed, restrictedId);
				expect(await reopened.auth.oauth.access(provider, restrictedId)).toBeUndefined();
				reopened.auth.sessions.unrestrict(provider, restrictedId, lease);
				expect((await reopened.auth.oauth.access(provider, restrictedId))?.accessToken).toBe(
					available ? "access-a" : undefined,
				);
				await clearChatGPTRegistration(b);
				expect(reopened.auth.keys.source(provider)).toBeUndefined();
				const start = () =>
					createAgentSession({
						...bareSessionOptions(),
						authStorage: client.auth,
						agentDir: tempDir.path(),
						cwd: tempDir.path(),
						sessionManager: resumed,
					});
				if (available) {
					const { session } = await start();
					try {
						expect(session.model?.provider).toBe(provider);
						expect(session.model?.id).toBe("gpt-6.2-sol");
						await selectChatGPTRegistration(b);
						const parentCredential = (await client.auth.oauth.access(provider, sessionId))?.credentialId;
						if (parentCredential === undefined) throw new Error("Expected a pinned parent credential");
						expect(client.auth.sessions.pin(provider, sessionId, parentCredential)).toBe(true);
						const childTranscript = SessionManager.inMemory(tempDir.path());
						recordCredentialPin(client.auth, childTranscript, "new-conversation", provider);
						for (const [manager, bearer] of [
							[SessionManager.inMemory(tempDir.path()), "access-a"],
							[childTranscript, "access-b"],
						] as const) {
							const { session: child } = await createAgentSession({
								...bareSessionOptions(),
								authStorage: client.auth,
								agentDir: tempDir.path(),
								cwd: tempDir.path(),
								model: session.model,
								sessionManager: manager,
								credentialSourceSessionId: sessionId,
							});
							try {
								expect((await client.auth.oauth.access(provider, child.agent.sessionId))?.accessToken).toBe(
									bearer,
								);
							} finally {
								await child.dispose();
							}
						}
						expect(await session.fork(reply.id)).toBe(true);
						expect((await client.auth.oauth.access(provider, session.sessionId))?.accessToken).toBe("access-a");
						const forkedFile = session.sessionFile;
						if (!forkedFile) throw new Error("Expected an entry-fork session file");
						const forked = await SessionManager.open(forkedFile);
						expect(forked.getCredentialPins().get(provider)?.hash).toBe(
							resumed.getCredentialPins().get(provider)?.hash,
						);
						await forked.close();
						const fresh = session.freshSession();
						expect(fresh?.sessionId).not.toBe(sessionId);
						expect((await client.auth.oauth.access(provider, session.sessionId))?.accessToken).toBe("access-a");
						expect(await session.resetSessionContext()).toBeDefined();
						expect((await client.auth.oauth.access(provider, session.sessionId))?.accessToken).toBe("access-a");
					} finally {
						await session.dispose();
					}
				} else {
					await expect(start()).rejects.toThrow(`Could not restore model ${model}`);
				}
				expect((await reopened.auth.oauth.access(provider, sessionId))?.accessToken).toBe(
					available ? "access-a" : undefined,
				);
				await selectChatGPTRegistration(b);
				const conflictSession = "new-conversation"; // This ID already belongs to B.
				await expect(
					createAgentSession({
						...bareSessionOptions(),
						authStorage: client.auth,
						agentDir: tempDir.path(),
						cwd: tempDir.path(),
						providerSessionId: conflictSession,
						sessionManager: await SessionManager.open(file),
					}),
				).rejects.toThrow("saved registration conflicts");
				expect((await client.auth.oauth.access(provider, conflictSession))?.accessToken).toBe("access-b");
				if (!available) expect(await reopened.auth.oauth.access(provider, sessionId)).toBeUndefined();
				if (!available) {
					await reopened.local.saveOAuth(provider, a);
					await reopened.auth.credentials.reload();
					expect((await reopened.auth.oauth.access(provider, sessionId))?.accessToken).toBe("access-a");
				}
			} finally {
				first?.auth.close();
				reopened?.auth.close();
				await broker.close();
				brokerStorage.close();
				setAgentDir(previousAgentDir);
			}
		},
	);
});
