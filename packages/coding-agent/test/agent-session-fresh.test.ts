import { describe, expect, it } from "bun:test";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({});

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
		await h.auth.credentials.set(
			"anthropic",
			["a", "b"].map(id => ({
				type: "oauth" as const,
				access: `access-${id}`,
				refresh: `refresh-${id}`,
				expires: Date.now() + 60 * 60_000,
				accountId: `account-${id}`,
				email: `${id}@example.com`,
			})),
		);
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
