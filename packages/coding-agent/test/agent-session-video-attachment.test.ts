/**
 * Video source paths must reach the model without appearing in the visible user bubble:
 * the user sees `[Video #N]` plus the contact sheet; a hidden, user-attributed companion
 * gives the agent the original path for `read` frame selectors.
 */
import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { richTextToPlainCopy } from "@oh-my-pi/pi-coding-agent/atoms/format";
import { buildSkillCommandPrompt } from "@oh-my-pi/pi-coding-agent/modes/skill-command";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { userTurnForRewind } from "@oh-my-pi/pi-coding-agent/session/user-turn-rewind";
import { createVideoPreviewImage, videoPreviewSource } from "@oh-my-pi/pi-coding-agent/utils/video-preview";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { useSessionHarness } from "./helpers/agent-session-9";

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const SOURCE_PATH = "/tmp/private-project/demo.mp4";
const h = useSessionHarness({ anthropic: "test-key", google: "test-key" });
const preview = () => createVideoPreviewImage({ type: "image", data: TINY_PNG, mimeType: "image/png" }, SOURCE_PATH);

it("hides the source path from the user message while retaining it in model context", async () => {
	const { session } = h.create();
	await session.prompt("Review [Video #1]", { images: [preview()] });

	expect(session.messages.find(m => m.role === "custom" && m.customType === "video-attachment")).toMatchObject({
		display: false,
		attribution: "user",
		content: expect.stringContaining(SOURCE_PATH),
	});
	const user = session.messages.find(message => message.role === "user");
	expect(user?.content).toEqual([
		{ type: "text", text: "Review [Video #1]" },
		expect.objectContaining({ type: "image" }),
	]);
	expect(JSON.stringify(convertToLlm(session.messages.filter(m => m.role !== "assistant")))).toContain(SOURCE_PATH);
});

it("removes a queued video contact sheet and its private source path before delivery", async () => {
	const { session } = h.create();
	let removed: boolean | undefined;
	session.agent.setOnBeforeYield(async () => {
		if (removed !== undefined) return;
		await session.followUp("Review [Video #1]", [preview()]);
		removed = session.removeQueuedMessage("Review [Video #1]", "followUp");
	});

	await session.prompt("start");
	await session.waitForIdle();

	expect(removed).toBe(true);
	expect(session.agent.hasQueuedMessages()).toBe(false);
	expect(session.messages.filter(message => message.role === "user" || message.role === "custom")).toEqual([
		expect.objectContaining({ role: "user", content: [{ type: "text", text: "start" }] }),
	]);
});

it.each(["pop", "clear"] as const)(
	"%s removes a queued video's hidden path with the restored prompt",
	async operation => {
		const { session } = h.create();
		await session.withQueueDrainPaused(async () => {
			await session.followUp("Review [Video #1]", [preview()]);
			const restored = operation === "pop" ? session.popLastQueuedMessage() : session.clearQueue().followUp[0];
			expect(restored?.text).toBe("Review [Video #1]");
			expect(restored?.images).toHaveLength(1);
			expect(videoPreviewSource(restored!.images![0])).toBe(SOURCE_PATH);
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});

		await session.prompt("New request");
		expect(JSON.stringify(session.messages)).not.toContain(SOURCE_PATH);
		expect(session.messages.filter(message => message.role === "user").map(message => message.content)).toEqual([
			[{ type: "text", text: "New request" }],
		]);
	},
);

describe("/skill:", () => {
	const gemini: Model = getBundledModel("google", "gemini-3-flash-preview");

	/** A `/skill:review` prompt with one attached video, built like the composer or CLI does. */
	async function skillPrompt(session: AgentSession, ...args: RichTextPart[]) {
		const video = h.dir.join("demo.mp4");
		await Bun.write(video, "video bytes");
		const filePath = h.dir.join("review", "SKILL.md");
		await Bun.write(filePath, "---\nname: review\ndescription: Review.\n---\nReview it.\n");
		const skill = { name: "review", description: "Review.", filePath, baseDir: h.dir.join("review"), source: "test" };
		const richText: RichTextPart[] = [{ type: "skill", name: "review" }, " ", ...args];
		const built = await buildSkillCommandPrompt(
			{ skillCommands: new Map([["skill:review", skill]]), session },
			richTextToPlainCopy(richText),
			"followUp",
			[createVideoPreviewImage({ type: "image", data: TINY_PNG, mimeType: "image/png" }, video)],
			undefined,
			richText,
		);
		if (!built) throw new Error("not a skill prompt");
		return { ...built, video };
	}

	it.each(["idle", "steer", "followUp"] as const)(
		"sends the video itself, numbered after earlier ones (%s)",
		async how => {
			const { session, mock } = h.create({
				model: gemini,
				sessionManager: SessionManager.create(h.dir.path(), h.dir.join("sessions")),
			});
			await session.prompt("Review [Video #1]", { images: [preview()] });
			const { message, video } = await skillPrompt(session, { type: "video", n: 1 });
			if (how === "idle") await session.promptCustomMessage(message);
			else {
				await session.withQueueDrainPaused(async () => {
					await session.promptCustomMessage(message, { streamingBehavior: how, queueOnly: true });
				});
				await session.waitForIdle();
			}

			const sent = mock.calls.at(-1)?.context.messages.slice(-2);
			expect(JSON.stringify(sent?.[0]?.content)).toContain(video);
			const content = sent?.[1]?.content;
			if (!Array.isArray(content)) throw new Error("no skill prompt in the request");
			expect(content.map(block => block.type)).toEqual(["text", "video"]);
			expect(content[0]).toMatchObject({ text: expect.stringContaining('<VID id="2"/>') });
			// The session's own copy: the original may be gone by the next request.
			expect(content[1]).toMatchObject({ videoId: "vid_2", sourcePath: expect.stringMatching(/^local:\/\//) });
		},
	);

	it("numbers the next video after a skill's one when the session is reopened", async () => {
		const sessions = h.dir.join("sessions");
		const first = h.create({ model: gemini, sessionManager: SessionManager.create(h.dir.path(), sessions) }).session;
		await first.promptCustomMessage((await skillPrompt(first, { type: "video", n: 1 })).message);
		await first.sessionManager.flush();

		const reopened = await SessionManager.open(first.sessionManager.getSessionFile()!, sessions);
		const { session, mock } = h.create({ model: gemini, sessionManager: reopened });
		await session.prompt("Review [Video #1]", { images: [preview()] });
		const content = mock.calls.at(-1)?.context.messages.at(-1)?.content;
		expect(content).toContainEqual(expect.objectContaining({ type: "video", videoId: "vid_2" }));
	});

	it("returns the video and drops its hidden notice when the queued prompt is popped", async () => {
		const { session } = h.create({ model: gemini });
		const { message, video } = await skillPrompt(session, { type: "video", n: 1 });
		await session.withQueueDrainPaused(async () => {
			await session.promptCustomMessage(message, { streamingBehavior: "followUp", queueOnly: true });
			const restored = session.popLastQueuedMessage();
			expect(restored?.richText).toContainEqual(expect.objectContaining({ type: "video", n: 1 }));
			expect(videoPreviewSource(restored!.images![0])).toBe(video);
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});
	});

	it("rewinds to before the hidden notice, with the video back on the draft", async () => {
		const { session } = h.create({ model: gemini });
		const { message, video } = await skillPrompt(session, "what happens here?");
		// A video the text does not mention, as with `omp "/skill:review …" @demo.mp4`, joins the draft as a video.
		expect(message.details.richText?.at(-1)).toMatchObject({ type: "video", n: 1 });
		await session.promptCustomMessage(message);

		const rows = session.sessionManager.getBranch().filter(entry => entry.type === "custom_message");
		const notice = rows.find(row => row.customType === "video-attachment");
		const prompt = rows.find(row => row.customType === "skill-prompt");
		if (!notice || !prompt) throw new Error("the skill prompt or its notice was not saved");
		const turn = userTurnForRewind(session.sessionManager, prompt);
		expect(turn.parentId).toBe(notice.parentId);
		expect(videoPreviewSource(turn.images[0]!)).toBe(video);
	});
});
