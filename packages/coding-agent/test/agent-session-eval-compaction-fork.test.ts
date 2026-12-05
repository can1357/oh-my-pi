import { expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { assistantMessage, sonnet, useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({});

const roleAndContent = (session: AgentSession) =>
	session.messages.map(message => ({
		role: message.role,
		content: "content" in message ? message.content : undefined,
	}));

it("keeps the compacted eval context in the fork's provider prefix", async () => {
	const settings = Settings.isolated({ "compaction.keepRecentTokens": 1 });
	const manager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	const evalToolSession: ToolSession = {
		cwd: h.dir.path(),
		hasUI: false,
		settings,
		getSessionFile: () => manager.getSessionFile() ?? null,
		getSessionSpawns: () => null,
		getEvalSessionId: () => "eval-fork-repro",
	};
	const extensionRunner = await h.extensions(
		pi =>
			pi.on("session_before_compact", event => ({
				compaction: {
					summary: "Earlier work was compacted.",
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					details: {},
				},
			})),
		manager,
	);
	manager.appendMessage({ role: "user", content: "first turn", timestamp: Date.now() });
	manager.appendMessage(
		assistantMessage(sonnet(), [{ type: "toolCall", id: "eval-1", name: "eval", arguments: { code: "1+1" } }]),
	);
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "eval-1",
		toolName: "eval",
		content: [{ type: "text", text: "2" }],
		isError: false,
		timestamp: Date.now(),
	});
	manager.appendMessage({ role: "user", content: "second turn", timestamp: Date.now() });
	const { session } = h.create({
		messages: manager.buildSessionContext().messages,
		sessionManager: manager,
		settings,
		extensionRunner,
		evalToolSession,
	});
	await session.compact();
	const next = { role: "user", content: "after compaction", timestamp: Date.now() } satisfies AgentMessage;
	manager.appendMessage(next);
	session.agent.appendMessage(next);
	await manager.flush();

	const forkManager = await SessionManager.forkFrom(
		session.sessionFile!,
		h.dir.path(),
		h.dir.join("forks"),
		undefined,
		{
			trigger: "fork",
		},
	);
	const { session: fork } = h.create({
		messages: forkManager.buildSessionContext().messages,
		sessionManager: forkManager,
		settings,
		evalToolSession,
	});
	expect(roleAndContent(fork)).toEqual(roleAndContent(session));
});
