import { describe, expect, it } from "bun:test";
import type { OAuthCredential } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({});

function oauthAccount(id: string): OAuthCredential {
	return {
		type: "oauth",
		access: `access-${id}`,
		refresh: `refresh-${id}`,
		expires: Date.now() + 60 * 60_000,
		accountId: `account-${id}`,
		email: `${id}@example.com`,
	};
}

function setup() {
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	return { ...h.create({ sessionManager, settings: {} }), sessionManager };
}

it("rotates only the provider-facing session id and prunes cached stream state", () => {
	const { agent, session, sessionManager } = setup();
	const persisted = {
		id: sessionManager.getSessionId(),
		file: sessionManager.getSessionFile(),
		header: sessionManager.getHeader()?.id,
	};
	let closeCount = 0;
	session.providerSessionState.set("websocket", { close: () => void closeCount++ });

	const result = session.freshSession()!;

	expect(result.previousSessionId).toBe(persisted.id);
	expect(result.sessionId).not.toBe(persisted.id);
	expect(result.closedProviderSessions).toBe(1);
	expect(agent.sessionId).toBe(result.sessionId);
	expect(session.sessionId).toBe(result.sessionId);
	expect({
		id: sessionManager.getSessionId(),
		file: sessionManager.getSessionFile(),
		header: sessionManager.getHeader()?.id,
	}).toEqual(persisted);
	expect(closeCount).toBe(1);
	expect(session.providerSessionState.size).toBe(0);
});

it("drops the transient provider id when a real new session starts", async () => {
	const { session, sessionManager } = setup();
	const fresh = session.freshSession()!;
	await session.newSession();
	expect(session.sessionId).toBe(sessionManager.getSessionId());
	expect(session.sessionId).not.toBe(fresh.sessionId);
});

describe("explicit account pin across a provider id rotation", () => {
	async function pinnedSession() {
		const { session } = setup();
		await h.auth.credentials.set("anthropic", [oauthAccount("a"), oauthAccount("b")]);
		const accountB = h.auth.oauth.accounts("anthropic").find(account => account.accountId === "account-b")!;
		expect(session.pinCurrentProviderOAuthAccount(accountB.credentialId)).toBe(true);
		return session;
	}

	it.each([
		["/clear", (session: AgentSession) => session.resetSessionContext()],
		["fresh session", (session: AgentSession) => session.freshSession()],
	] as const)("keeps the explicit pin after %s", async (_name, rotate) => {
		const session = await pinnedSession();
		const before = session.sessionId;
		await rotate(session);
		expect(session.sessionId).not.toBe(before);
		expect(h.auth.sessions.sticky?.("anthropic", session.sessionId)?.explicit).toBe(true);
		expect(h.auth.oauth.identity("anthropic", session.sessionId)?.accountId).toBe("account-b");
	});

	it("does not carry automatic affinity into the fresh id", async () => {
		const session = await pinnedSession();
		expect(session.unpinCurrentProviderOAuthAccount()).toBe(true);
		const accountA = h.auth.oauth.accounts("anthropic").find(account => account.accountId === "account-a")!;
		h.auth.sessions.pin("anthropic", session.sessionId, accountA.credentialId, { restoredAtMs: Date.now() });
		await session.resetSessionContext();
		expect(h.auth.sessions.sticky?.("anthropic", session.sessionId)).toBeUndefined();
	});
});

it.each(["pin", "unpin"])("honors /session %s after /clear and a SQLite-backed restart", async action => {
	const dbPath = h.dir.join("auth.db");
	const openAuth = async () => {
		const auth = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath), {
			usageProviderResolver: () => undefined,
		});
		h.defer(() => auth.close());
		await auth.credentials.reload();
		return auth;
	};
	const openSession = (auth: AuthStorage, sessionManager: SessionManager) =>
		h.create({ sessionManager, modelRegistry: new ModelRegistry(auth, h.dir.join("models.yml")) }).session;

	const auth = await openAuth();
	await auth.credentials.set("anthropic", [oauthAccount("a"), oauthAccount("b")]);
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	const session = openSession(auth, sessionManager);
	sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	sessionManager.appendMessage(assistantMessage(session.model!, [{ type: "text", text: "hi" }]));
	const accounts = auth.oauth.accounts("anthropic", session.sessionId);
	const accountA = accounts.find(account => account.accountId === "account-a")!;
	const accountB = accounts.find(account => account.accountId === "account-b")!;
	if (action === "unpin") {
		expect(session.pinCurrentProviderOAuthAccount(accountA.credentialId)).toBe(true);
	} else {
		auth.sessions.pin("anthropic", session.sessionId, accountA.credentialId, { restoredAtMs: Date.now() });
	}

	await session.resetSessionContext();
	if (action === "pin") expect(session.pinCurrentProviderOAuthAccount(accountB.credentialId)).toBe(true);
	else expect(session.unpinCurrentProviderOAuthAccount()).toBe(true);
	await sessionManager.flush();
	await session.dispose();

	const resumedAuth = await openAuth();
	const resumed = openSession(resumedAuth, await SessionManager.open(sessionManager.getSessionFile()!));
	if (action === "pin") {
		expect(await resumedAuth.keys.get("anthropic", resumed.sessionId)).toBe("access-b");
		expect(resumed.unpinCurrentProviderOAuthAccount()).toBe(true);
	} else {
		expect(resumed.unpinCurrentProviderOAuthAccount()).toBe(false);
	}
});
