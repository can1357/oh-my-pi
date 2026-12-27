import { afterEach, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { mockSessionStream } from "./helpers/Ucodingagen10";

afterEach(() => vi.restoreAllMocks());

it("retains fork affinity when pinning auto at its current effort until a different effort ships", async () => {
	await using kit = new LeanSessionKit("selector-", { keys: ["openai"] });
	mockSessionStream("ok");
	const session = await kit.start({
		model: getBundledModel("openai", "gpt-5.4"),
		thinkingLevel: AUTO_THINKING,
		providerPromptCacheKey: "parent",
		providerPromptCacheKeySource: "fork",
	});
	const level = session.thinkingLevel;
	session.setThinkingLevel(level, true);
	expect(session.sessionManager.buildSessionContext().configuredThinkingLevel).toBe(level);
	await session.prompt("pinned");
	expect(session.agent.promptCacheKey).toBe("parent");
	session.setThinkingLevel(level === ThinkingLevel.High ? ThinkingLevel.Low : ThinkingLevel.High);
	await session.prompt("changed");
	expect(session.agent.promptCacheKey).toBeUndefined();
});

it("keeps the inherited key across max and xhigh on a capped ladder", async () => {
	await using kit = new LeanSessionKit("selector-", { keys: ["anthropic"] });
	mockSessionStream("ok");
	const session = await kit.start({
		model: getBundledModel("anthropic", "claude-sonnet-4-5"),
		thinkingLevel: Effort.XHigh,
		providerPromptCacheKey: "parent",
		providerPromptCacheKeySource: "fork",
	});
	for (const level of [Effort.Max, Effort.XHigh]) {
		session.setThinkingLevel(level, true);
		expect(session.thinkingLevel).toBe(Effort.XHigh);
		await session.prompt("same effort");
		expect(session.agent.promptCacheKey).toBe("parent");
	}
});
