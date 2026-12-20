/**
 * Contract: a snapcompact compaction moves every summarized message into its archive. A custom message an extension
 * or background job recorded reaches the provider as developer context, so leaving it out of the archive removes it
 * from every later request.
 */
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	assistant,
	compactions,
	latestArchive,
	pinnedModel,
	useSnapcompactSessions,
} from "./helpers/t-agent-session-6";

const SONNET = pinnedModel("anthropic", "claude-sonnet-4-5");
const NOTE = "Background job: build 4711 failed on linux-arm64";
const harness = useSnapcompactSessions();

function user(text: string, timestamp: number): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp };
}

function prose(word: string, count: number): string {
	return Array.from({ length: count }, (_, index) => `${word}${index % 97}`).join(" ");
}

describe("AgentSession snapcompact archive of custom messages", () => {
	// Failure mode: the turn a custom message starts is split by the cut, and snapcompact archives the turn prefix
	// without that message, so the job's result is gone from the provider history.
	it("archives a custom message that opens the split turn", async () => {
		const sessionManager = SessionManager.inMemory();
		const note: AgentMessage = {
			role: "custom",
			customType: "job-result",
			content: NOTE,
			display: false,
			attribution: "agent",
			timestamp: 3,
		};
		const history: AgentMessage[] = [
			user(prose("question", 6000), 1),
			assistant(SONNET, prose("answer", 6000), 20, 10),
			note,
			assistant(SONNET, "noted", 20, 10),
		];
		for (const message of history) {
			if (message.role === "custom")
				sessionManager.appendCustomMessageEntry("job-result", NOTE, false, undefined, "agent", 3);
			else if (message.role === "user" || message.role === "assistant") sessionManager.appendMessage(message);
		}
		const session = harness.create(
			SONNET,
			{ "compaction.keepRecentTokens": 1, "compaction.autoContinue": false, "compaction.asyncEnabled": false },
			{ sessionManager, messages: history },
		);

		await session.compact(undefined, { mode: "snapcompact" });

		expect(compactions(session)).toHaveLength(1);
		const archived = latestArchive(session)?.text ?? "";
		expect(archived).toContain("question17");
		expect(archived).toContain(NOTE);
		expect(JSON.stringify(convertToLlm(session.agent.state.messages))).toContain(NOTE);
	});
});
