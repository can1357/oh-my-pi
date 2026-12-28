import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AudioContent, ImageContent, UserMessage } from "@oh-my-pi/pi-ai";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { imageAttachmentSource, tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import type { RichTextAtom } from "@oh-my-pi/pi-wire";
import {
	assistantMessage,
	inlineExtensionRunner,
	stubTool,
	useSessionHarness,
	userMessage,
	writeLocalUrl,
} from "./helpers/agent-session-8";
import { createPrefixBindingModel } from "./helpers/Ucodingagen19";

const harness = useSessionHarness();

const IMAGE: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
const RECORDING: AudioContent = { type: "audio", data: "QQ==", mimeType: "audio/wav" };
const UNAVAILABLE: AudioContent = { ...RECORDING, data: `blob:sha256:${"0".repeat(64)}` };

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

	it.each(["navigateTree", "branch"] as const)(
		"sends only the replacement screenshot after reopening and rewinding via %s",
		async mode => {
			const manager = SessionManager.create(harness.cwd, path.join(harness.cwd, `screenshots-${mode}`));
			const original = harness.create({ sessionManager: manager, mock: { handler: { content: ["ok"] } } });
			const attach = (name: string) => tagImageAttachmentSource(IMAGE, path.join(harness.cwd, name), "image");
			await original.session.prompt("keep", { images: [attach("first.png")] });
			await original.session.prompt("replace", { images: [attach("wrong.png")] });
			await manager.close();

			const resumed = await SessionManager.open(original.session.sessionFile!);
			const { session, mock } = harness.create({
				sessionManager: resumed,
				agent: { convertToLlm },
				mock: { handler: { content: ["ok"] } },
			});
			const targetId = session.getUserMessagesForBranching().at(-1)!.entryId;
			let draftText: string;
			let draftImages: ImageContent[];
			if (mode === "branch") {
				const draft = await session.branch(targetId);
				draftText = draft.selectedText;
				draftImages = draft.selectedImages;
			} else {
				const draft = await session.navigateTree(targetId);
				draftText = draft.editorText ?? "";
				draftImages = draft.editorImages ?? [];
			}
			expect(imageAttachmentSource(draftImages[0]!)?.path).toBe(path.join(harness.cwd, "wrong.png"));
			await session.prompt(draftText, { images: [attach("correct.png")] });
			const wire = JSON.stringify(mock.calls.at(-1)!.context.messages);
			expect(wire).toContain("first.png");
			expect(wire).toContain("correct.png");
			expect(wire).not.toContain("wrong.png");
		},
	);

	it.each<"navigateTree" | "branch">(["navigateTree", "branch"])(
		"leaves the branch intact when two recordings claim one slot via %s",
		async mode => {
			const { session, sessionManager } = harness.create();
			const id = sessionManager.appendMessage({
				role: "user",
				richText: [
					{ type: "audio", n: 1, link: "local://first.wav" },
					{ type: "audio", n: 1, link: "local://second.wav" },
				],
				content: [{ type: "audio", data: "Qg==", mimeType: "audio/wav", sourcePath: "local://second.wav" }],
				timestamp: 42,
			});
			const leaf = sessionManager.appendMessage(assistantMessage("ok"));
			const sessionId = sessionManager.getSessionId();

			await expect(session[mode](id)).rejects.toThrow(/audio #1/);
			expect(sessionManager.getSessionId()).toBe(sessionId);
			expect(sessionManager.getLeafId()).toBe(leaf);
		},
	);

	it.each<[string, Pick<UserMessage, "richText" | "content">, RegExp]>([
		[
			"a chip in nested pastes without its recording",
			{
				richText: [
					{ type: "paste", n: 1, content: ["log ", { type: "paste", n: 2, content: { type: "audio", n: 2 } }] },
				],
				content: [RECORDING],
			},
			/audio #2 is missing/,
		],
		[
			"a linked chip whose recording's bytes are unavailable",
			{ richText: [{ type: "audio", n: 1, link: "local://recording.wav" }], content: [UNAVAILABLE] },
			/audio #1 is missing/,
		],
		[
			"a chip linked to another kept recording",
			{
				richText: [{ type: "audio", n: 1, link: "local://first.wav" }],
				content: [{ ...RECORDING, sourcePath: "local://second.wav" }],
			},
			/audio #1 refers to different recordings/,
		],
		[
			"a chip linked to another original file",
			{
				richText: [{ type: "audio", n: 1, link: "/clips/first.wav" }],
				content: [{ ...RECORDING, sourcePath: "/clips/second.wav" }],
			},
			/audio #1 refers to different recordings/,
		],
		[
			"an older prompt's marker without its recording",
			{ content: [{ type: "text", text: "compare [Audio #1] with [Audio #2]" }, RECORDING] },
			/audio #2 is missing/,
		],
		[
			"an older prompt's marker whose recording's bytes are unavailable",
			{ content: [{ type: "text", text: "summarize [Audio #1]" }, UNAVAILABLE] },
			/audio #1 is missing/,
		],
	])("refuses to rewind a prompt with %s", async (_case, prompt, reason) => {
		const { session, sessionManager } = harness.create();
		const id = sessionManager.appendMessage({ role: "user", ...prompt, timestamp: 42 });
		await expect(session.navigateTree(id)).rejects.toThrow(reason);
		expect(sessionManager.getLeafId()).toBe(id);
	});

	// A pasted file's chip links the original, while its recording names the copy the session kept.
	const clip: RichTextAtom = { type: "audio", n: 1, link: "/clips/one.wav" };
	const kept: AudioContent = { ...RECORDING, sourcePath: "local://attached-audio-1.wav" };
	// Only the guard's verdict: whether the draft gets its recordings back is not checked here.
	it.each<[string, Pick<UserMessage, "richText" | "content">]>([
		["repeated chips for one kept recording", { richText: [clip, " again ", clip], content: [kept] }],
		["an older prompt's marker with its recording", { content: [{ type: "text", text: "[Audio #1]" }, kept] }],
	])("does not refuse to rewind a prompt with %s", async (_case, prompt) => {
		const { session, sessionManager } = harness.create();
		const before = sessionManager.appendMessage(assistantMessage("before"));
		const id = sessionManager.appendMessage({ role: "user", ...prompt, timestamp: 42 });
		expect((await session.navigateTree(id)).cancelled).toBe(false);
		expect(sessionManager.getLeafId()).toBe(before);
	});

	it("restores video attachment metadata (kind, keptPath, videoId) when rewinding a prompt", async () => {
		const { session, sessionManager } = harness.create();
		const kept = sessionManager.appendMessage(userMessage("earlier"));
		sessionManager.appendCustomMessageEntry(
			"video-attachment",
			"video notice",
			false,
			{ index: 1, path: "/clips/demo.mp4", keptPath: "local://attached-video-1.mp4", videoId: "vid_1" },
			"user",
			42,
		);
		const id = sessionManager.appendMessage({ role: "user", content: [IMAGE], timestamp: 42 });

		const { editorImages } = await session.navigateTree(id);
		expect(sessionManager.getLeafId()).toBe(kept);
		expect(imageAttachmentSource(editorImages![0]!)).toEqual({
			path: "/clips/demo.mp4",
			kind: "video",
			keptPath: "local://attached-video-1.mp4",
			videoId: "vid_1",
		});
	});

	it("takes older companions back across a catalog update, without adopting a previously orphaned source", async () => {
		const { session, sessionManager } = harness.create();
		const kept = sessionManager.appendCustomMessageEntry("extension", "keep this context", false);
		sessionManager.appendCustomMessageEntry(
			"image-attachment",
			"stale",
			false,
			{ index: 1, path: "old.png" },
			"user",
			1,
		);
		sessionManager.appendCustomMessageEntry("ultrathink-notice", "think harder", false, undefined, "user", 2);
		sessionManager.appendCustomMessageEntry("tool-roster-notice", "roster changed", false);
		sessionManager.appendCustomMessageEntry("fleet", "status", true, undefined, "agent", 2, true);
		const id = sessionManager.appendMessage({ role: "user", content: [IMAGE], timestamp: 2 });

		const { editorImages } = await session.navigateTree(id);
		expect(sessionManager.getLeafId()).toBe(kept);
		expect(editorImages).toEqual([IMAGE]);
		expect(imageAttachmentSource(editorImages![0]!)).toBeUndefined();
	});

	it("keeps the approved-plan reference and the live tool roster on the branch when rewinding a prompt with preludes", async () => {
		const readTool = stubTool("read");
		const bashTool = stubTool("bash");
		const { session, sessionManager, mock } = harness.create({
			model: { ...createPrefixBindingModel(), input: ["text", "image"] },
			tools: [readTool],
			agent: { convertToLlm },
			mock: { handler: { content: ["ok"] } },
			config: {
				toolRegistry: new Map([
					["read", readTool],
					["bash", bashTool],
				]),
				builtInToolNames: ["read", "bash"],
				rebuildSystemPrompt: async names => ({ systemPrompt: [`tools:${names.join(",")}`] }),
			},
		});
		const attach = (name: string) => tagImageAttachmentSource(IMAGE, path.join(harness.cwd, name), "image");

		// 1. Approved plan reference precedes the first execution prompt's own attachment notice.
		const planUrl = "local://PLAN.md";
		const planBody = "Step 1: preserve plan-mode-reference across rewind";
		writeLocalUrl(sessionManager, planUrl, planBody);
		session.setPlanReferencePath(planUrl);
		await session.setActiveToolPresentation(["read"], []);

		await session.prompt("execute plan", { images: [attach("wrong-plan.png")] });
		const firstPromptId = session.getUserMessagesForBranching().at(-1)!.entryId;
		await session.navigateTree(firstPromptId);
		await session.prompt("execute plan", { images: [attach("right-plan.png")] });

		const afterPlanRewind = JSON.stringify(mock.calls.at(-1)!.context.messages);
		expect(afterPlanRewind).toContain(planBody);
		expect(afterPlanRewind).toContain("right-plan.png");
		expect(afterPlanRewind).not.toContain("wrong-plan.png");

		// 2. A live mid-session tool-roster notice precedes the prompt's own attachment notice and survives rewind.
		await session.setActiveToolPresentation(["read", "bash"], []);
		await session.prompt("use bash", { images: [attach("wrong-roster.png")] });
		const secondPromptId = session.getUserMessagesForBranching().at(-1)!.entryId;
		await session.navigateTree(secondPromptId);
		await session.prompt("use bash", { images: [attach("right-roster.png")] });

		const afterRosterRewind = JSON.stringify(mock.calls.at(-1)!.context.messages);
		expect(afterRosterRewind).toContain("bash");
		expect(afterRosterRewind).toContain("right-roster.png");
		expect(afterRosterRewind).not.toContain("wrong-roster.png");
		// Uncached replies leave the head free to fold: the rewound request declares bash itself, so no
		// notice calls it not yet callable.
		expect((mock.calls.at(-1)!.context.tools ?? []).map(tool => tool.name)).toEqual(["read", "bash"]);
		expect(
			sessionManager
				.getBranch()
				.some(entry => entry.type === "custom_message" && entry.customType === "tool-roster-notice"),
		).toBe(false);
	});

	it("summarizes the abandoned prompt and its prelude, even when nothing precedes them", async () => {
		const manager = SessionManager.inMemory(harness.cwd);
		const extensionRunner = await inlineExtensionRunner(harness, manager, api => {
			api.on("session_before_tree", event => ({
				summary: { summary: event.preparation.entriesToSummarize.map(entry => entry.id).join(" ") },
			}));
		});
		const { session } = harness.create({ sessionManager: manager, config: { extensionRunner } });
		const prelude = manager.appendCustomMessageEntry("ultrathink-notice", "think", false, undefined, "user");
		const request = manager.appendMessage(userMessage("discard"));
		const reply = manager.appendMessage(assistantMessage("discarded reply"));
		const result = await session.navigateTree(request, { summarize: true });
		expect(result.summaryEntry).toMatchObject({ parentId: null, summary: `${prelude} ${request} ${reply}` });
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

	it("lists user-invoked skill prompts by their draft in getUserMessagesForBranching and branches from them", async () => {
		const { session, sessionManager } = harness.create();
		sessionManager.appendMessage(userMessage("first"));
		sessionManager.appendMessage(assistantMessage("ok"));
		const skillEntryId = sessionManager.appendCustomMessageEntry(
			"skill-prompt",
			"expanded skill body",
			true,
			{ name: "deploy", args: "staging" },
			"user",
		);
		sessionManager.appendMessage(assistantMessage("done"));
		// An agent-attributed skill prompt must stay excluded, not just other custom types.
		sessionManager.appendCustomMessageEntry(
			"skill-prompt",
			"auto-injected skill body",
			true,
			{ name: "auto", args: "" },
			"agent",
		);

		expect(session.getUserMessagesForBranching()).toEqual([
			{ entryId: expect.any(String), text: "first" },
			{ entryId: skillEntryId, text: "/skill:deploy staging" },
		]);
		expect(await session.branch(skillEntryId)).toMatchObject({
			selectedText: "/skill:deploy staging",
			cancelled: false,
		});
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
