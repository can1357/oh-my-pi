import { expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { siblingBranchPaths } from "../src/modes/view-model/overlays/rewind-variants";
import { createAssistantMessage } from "./helpers/agent-session-setup";

it("follows a sibling's reply past a late model_usage leaf", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	const fork = manager.appendMessage({ ...createAssistantMessage("first answer"), timestamp: 2 });
	const siblingPrompt = manager.appendMessage({ role: "user", content: "sibling prompt", timestamp: 3 });
	const sibling = { ...createAssistantMessage("sibling reply"), timestamp: 4 };
	const siblingReply = manager.appendMessage(sibling);
	manager.branch(fork);
	const activePrompt = manager.appendMessage({ role: "user", content: "active prompt", timestamp: 5 });
	manager.appendMessage({ ...createAssistantMessage("active reply"), timestamp: 6 });
	const { api, provider, model, usage } = sibling;
	manager.appendModelUsage(
		{ purpose: "composer-prediction", api, provider, model, usage, stopReason: "stop" },
		{ sessionId: manager.getSessionId(), parentId: siblingPrompt },
	);

	const paths = siblingBranchPaths(manager.getTree(), activePrompt);
	expect(paths).toHaveLength(1);
	expect(paths[0]!.rootId).toBe(siblingPrompt);
	expect(paths[0]!.entries.map(entry => entry.id)).toEqual([siblingPrompt, siblingReply]);
});
