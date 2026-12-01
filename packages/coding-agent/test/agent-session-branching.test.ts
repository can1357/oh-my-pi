import { describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent, UserMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, useSessionHarness, userMessage } from "./helpers/agent-session-8";

const harness = useSessionHarness();

const IMAGE: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };

describe("AgentSession branching", () => {
	it.each([
		["a persisted session", false],
		["--no-session mode", true],
	])("branches from the middle and the start of a conversation in %s", async (_case, inMemory) => {
		const sessionManager = inMemory
			? undefined
			: SessionManager.create(harness.cwd, path.join(harness.cwd, "sessions"));
		const { session } = harness.create({ mock: { handler: { content: ["ok"] } }, sessionManager });
		await session.prompt("Say one", { images: [IMAGE] });
		for (const text of ["Say two", "Say three"]) await session.prompt(text);
		const userMessages = session.getUserMessagesForBranching();
		expect(userMessages.map(message => message.text)).toEqual(["Say one", "Say two", "Say three"]);

		expect((await session.branch(userMessages[1].entryId)).selectedText).toBe("Say two");
		expect(session.messages.map(message => message.role)).toEqual(["user", "assistant"]);

		expect(await session.branch(userMessages[0].entryId)).toEqual({
			selectedText: "Say one",
			selectedImages: [IMAGE],
			cancelled: false,
		});
		expect(session.messages).toHaveLength(0);
		if (inMemory) expect(session.sessionFile).toBeUndefined();
		else expect(fs.existsSync(session.sessionFile!)).toBe(true);
	});

	it.each([
		["a mid-conversation prompt", 1],
		["the first prompt", 0],
	])("branching before %s keeps the source session's prompt-cache affinity", async (_case, index) => {
		const { session, sessionManager } = harness.create();
		const first = sessionManager.appendMessage(userMessage("one"));
		sessionManager.appendMessage(assistantMessage("ok"));
		const second = sessionManager.appendMessage(userMessage("two"));
		sessionManager.appendMessage(assistantMessage("ok"));
		const sourceId = sessionManager.getSessionId();
		expect(session.agent.promptCacheKey).toBeUndefined();

		await session.branch([first, second][index]);

		expect(sessionManager.getSessionId()).not.toBe(sourceId);
		expect(session.agent.sessionId).toBe(sessionManager.getSessionId());
		expect(session.agent.promptCacheKey).toBe(sourceId);
		// Changing the request shape makes the inherited affinity useless; it falls back to the session id.
		session.setThinkingLevel(ThinkingLevel.High);
		expect(session.agent.promptCacheKey).toBeUndefined();
	});

	it("preserves an explicit title when branching before the first prompt", async () => {
		const { session, sessionManager } = harness.create();
		const entryId = sessionManager.appendMessage(userMessage("hello"));
		await sessionManager.setSessionName("new-ds", "user");

		await session.branch(entryId);

		expect(sessionManager.getSessionName()).toBe("new-ds");
		expect(sessionManager.titleSource).toBe("user");
		expect(await sessionManager.setSessionName("automatic", "auto")).toBe(false);
		expect(sessionManager.getSessionName()).toBe("new-ds");
	});

	const second: ImageContent = { type: "image", data: "Qg==", mimeType: "image/jpeg" };
	it.each<[string, UserMessage["content"], string, ImageContent[] | undefined]>([
		[
			"keeps multi-image order so positional markers stay aligned",
			[{ type: "text", text: "compare [Image #1, 1x1] with [Image #2, 2x2]" }, IMAGE, second],
			"compare [Image #1, 1x1] with [Image #2, 2x2]",
			[IMAGE, second],
		],
		["leaves editorImages unset for a prompt without images", "plain text turn", "plain text turn", undefined],
	])("navigating the tree to a user prompt %s", async (_case, content, editorText, editorImages) => {
		const { session, sessionManager } = harness.create();
		const entryId = sessionManager.appendMessage(userMessage(content));
		sessionManager.appendMessage(assistantMessage("ok"));

		const result = await session.navigateTree(entryId);

		expect(result.editorText).toBe(editorText);
		expect(result.editorImages).toEqual(editorImages);
	});

	it("rewinds past a user prompt that is the current leaf", async () => {
		// A turn aborted before any assistant reply leaves the user prompt as
		// the leaf; rewinding to it must still move the leaf to its parent and
		// hand the prompt back, not report a no-op.
		const { session, sessionManager } = harness.create();
		sessionManager.appendMessage(userMessage("first"));
		const parentId = sessionManager.appendMessage(assistantMessage("reply"));
		const leafId = sessionManager.appendMessage(userMessage("aborted prompt"));

		expect(await session.navigateTree(leafId)).toMatchObject({ editorText: "aborted prompt", cancelled: false });
		expect(sessionManager.getLeafId()).toBe(parentId);
	});
});
