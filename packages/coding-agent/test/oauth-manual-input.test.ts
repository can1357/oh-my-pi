import { expect, it } from "bun:test";
import { OAuthManualInputManager } from "@oh-my-pi/pi-coding-agent/modes/oauth-manual-input";

it("a second provider cannot replace a pending input and submission clears it", async () => {
	const manager = new OAuthManualInputManager();
	expect(manager.submit("unsolicited callback")).toBe(false);
	const pending = manager.waitForInput("openai-codex");
	expect(manager.tryWaitForInput("mcp")).toBeUndefined();
	expect(manager.pendingProviderId).toBe("openai-codex");
	expect(manager.submit("callback-url")).toBe(true);
	await expect(pending).resolves.toBe("callback-url");
	expect(manager.hasPending()).toBe(false);
});

it("clearing input rejects the waiter and ignores a late callback", async () => {
	const manager = new OAuthManualInputManager();
	const pending = manager.waitForInput("anthropic");
	manager.clear();
	await expect(pending).rejects.toThrow("Manual OAuth input cleared");
	expect(manager.submit("late-url")).toBe(false);
});
