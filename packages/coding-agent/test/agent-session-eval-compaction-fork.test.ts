import { expect, it, spyOn } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { computeNonMessageTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { assistantMessage, sonnet, useSessionHarness } from "./helpers/agent-session-9";
import { assistant, compactions, endTurn, pinnedModel } from "./helpers/t-agent-session-6";

const h = useSessionHarness();

const roleAndContent = (session: AgentSession) =>
	session.messages.map(message => ({
		role: message.role,
		content: "content" in message ? message.content : undefined,
	}));

function evalToolSessionFor(manager: SessionManager, settings: Settings): ToolSession {
	return {
		cwd: h.dir.path(),
		hasUI: false,
		settings,
		getSessionFile: () => manager.getSessionFile() ?? null,
		getSessionSpawns: () => null,
		getEvalSessionId: () => "eval-fork-repro",
	};
}

/** A first turn that ran `eval`, so every later history rewrite carries an eval state snapshot. */
function appendEvalTurn(manager: SessionManager): void {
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
}

it("keeps the compacted eval context in the fork's provider prefix", async () => {
	const settings = Settings.isolated({ "compaction.keepRecentTokens": 1 });
	const manager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	const evalToolSession = evalToolSessionFor(manager, settings);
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
	appendEvalTurn(manager);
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

	const forkManager = await SessionManager.forkFrom(session.sessionFile!, h.dir.path(), h.dir.join("forks"));
	const { session: fork } = h.create({
		messages: forkManager.buildSessionContext().messages,
		sessionManager: forkManager,
		settings,
		evalToolSession,
	});
	expect(roleAndContent(fork)).toEqual(roleAndContent(session));
});

// Counting the eval snapshot up front spares a whole-file rewrite, also with no kept tail or a session_compact message.
it("counts the eval snapshot in an auto-compaction's tokensAfter without rewriting the session file", async () => {
	const model = pinnedModel("anthropic", "claude-haiku-5-5", 100_000);
	const settings = Settings.isolated({
		"compaction.methodOrder": ["soft"],
		"compaction.thresholdPercent": 40,
		"compaction.keepRecentTokens": 20_000,
		"compaction.autoContinue": false,
		"compaction.asyncEnabled": false,
	});
	for (const keepsTail of [true, false]) {
		const sessionDir = h.dir.join(`sessions-${keepsTail}`);
		const manager = SessionManager.create(h.dir.path(), sessionDir);
		appendEvalTurn(manager);
		manager.appendMessage({ role: "user", content: "abc".repeat(12_000), timestamp: Date.now() });
		manager.appendMessage(assistant(model, "abc".repeat(12_000), 27_000, 9_000));
		let committed = 0;
		const extensionRunner = await h.extensions(
			pi =>
				pi.on("session_compact", async () => {
					committed =
						computeNonMessageTokens(session, session.agent.tokenizer, session.settings.revision) +
						session.agent.tokenizer.countMessages(convertToLlm(session.messages), {
							excludeEncryptedReasoning: true,
						});
					await session.sendCustomMessage({ customType: "carry-forward", content: "Noted.", display: false });
				}),
			manager,
		);
		const { session } = h.create({
			model,
			messages: manager.buildSessionContext().messages,
			sessionManager: manager,
			settings,
			extensionRunner,
			evalToolSession: evalToolSessionFor(manager, settings),
		});
		const summarize = spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "concise summary of earlier turns",
			firstKeptEntryId: keepsTail ? preparation.firstKeptEntryId : "",
			tokensBefore: preparation.tokensBefore,
		}));
		h.defer(() => summarize.mockRestore());
		const rewrite = spyOn(manager, "rewriteEntries");
		await endTurn(session, assistant(model, "abc".repeat(4_000), 45_000, 3_000), { untilResult: true });
		expect(rewrite).not.toHaveBeenCalled();
		expect(compactions(session)[0].tokensAfter).toBe(committed);
		await manager.flush();
		const resumed = (await SessionManager.open(manager.getSessionFile()!, sessionDir)).getBranch();
		expect(resumed.findLast(saved => saved.type === "compaction")).toMatchObject({ tokensAfter: committed });
	}
});
