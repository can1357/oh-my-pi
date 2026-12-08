/** E2E: manual compaction against the real Anthropic API, persisted and in-memory. */
import { describe, expect, it } from "bun:test";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { useSessionHarness } from "./helpers/agent-session-9";
import { e2eApiKey } from "./utilities";

describe.skipIf(!e2eApiKey("ANTHROPIC_API_KEY"))("AgentSession compaction e2e", () => {
	const h = useSessionHarness();

	it.each([false, true])(
		"compacts history via compact() (in-memory: %p)",
		async inMemory => {
			const sessionManager = inMemory
				? SessionManager.inMemory()
				: SessionManager.create(h.dir.path(), h.dir.path());
			const { session } = h.create({
				systemPrompt: ["You are a helpful assistant. Be concise."],
				agent: { getApiKey: () => e2eApiKey("ANTHROPIC_API_KEY"), streamFn: undefined },
				settings: { "compaction.keepRecentTokens": 1 },
				sessionManager,
			});
			const events: AgentSessionEvent[] = [];
			session.subscribe(event => events.push(event));
			await session.prompt("What is 2+2? Reply with just the number.");
			await session.prompt("What is 3+3? Reply with just the number.");

			const result = await session.compact();

			expect(result.summary.length).toBeGreaterThan(0);
			expect(result.tokensBefore).toBeGreaterThan(0);
			expect(session.messages[0].role).toBe("compactionSummary");
			const compactions = sessionManager.getEntries().filter(e => e.type === "compaction");
			expect(compactions).toHaveLength(1);
			expect(compactions[0]).toMatchObject({
				firstKeptEntryId: expect.any(String),
				tokensBefore: expect.any(Number),
			});
			expect(events.some(e => e.type === "auto_compaction_start" || e.type === "auto_compaction_end")).toBe(false);
		},
		120000,
	);
});
