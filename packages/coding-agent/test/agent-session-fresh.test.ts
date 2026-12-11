import { expect, it } from "bun:test";
import { AppendOnlyContextManager } from "@oh-my-pi/pi-agent-core";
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
	const appendOnlyContext = new AppendOnlyContextManager();
	agent.setAppendOnlyContext(appendOnlyContext);
	appendOnlyContext.syncMessages([{ role: "user", content: "cached context" }]);
	appendOnlyContext.build({ systemPrompt: ["Test"], messages: [], tools: [] }, { intentTracing: false });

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
	expect(appendOnlyContext.log.length).toBe(0);
	expect(appendOnlyContext.prefix.built).toBe(false);
});

it("drops the transient provider id when a real new session starts", async () => {
	const { session, sessionManager } = setup();
	const fresh = session.freshSession()!;
	await session.newSession();
	expect(session.sessionId).toBe(sessionManager.getSessionId());
	expect(session.sessionId).not.toBe(fresh.sessionId);
});
