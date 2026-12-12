import { afterEach, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import type { ImageContent, Message } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { convertToLlm, type CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { imageAttachmentSource, tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { useSessionHarness } from "./helpers/agent-session-9";
import { createTestImageDescriptions } from "./helpers/image-description";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const skill: Pick<CustomMessage, "customType" | "content" | "display" | "attribution" | "details"> = {
	customType: "skill-prompt",
	content: [
		{ type: "text", text: "Expanded skill. What is in the image?" },
		{ type: "image", data: PNG, mimeType: "image/png" },
	],
	display: true,
	attribution: "user",
	details: { name: "review", args: "describe" },
};

const h = useSessionHarness({ zai: "test-key", google: "test-key" });
afterEach(() => vi.restoreAllMocks());

/** A session on the text-only `zai/glm-5.3`, with the vision role describing images as "A red square." */
function setup() {
	const settings = Settings.isolated({
		"compaction.enabled": false,
		modelRoles: { vision: "zai/glm-5.3-flash:max", default: "zai/glm-5.3:max" },
	});
	const descriptions = createTestImageDescriptions({
		modelRegistry: h.registry,
		settings,
		artifactsDir: h.dir.path(),
		description: "A red square.",
	});
	const { session, mock } = h.create({
		model: getBundledModel("zai", "glm-5.3")!,
		mock: { handler: () => ({ content: ["done"] }) },
		agent: { transformProviderContext: descriptions.transform },
		settings,
		toolRegistry: new Map(),
	});
	return { session, mock, visionCalls: descriptions.calls };
}

/** The skill prompt in the request the text-only model received, with its image replaced by the description. */
function expectDescribedSkill(messages: readonly Message[] | undefined) {
	const prompt = JSON.stringify(
		messages?.find(message => JSON.stringify(message.content).includes("Expanded skill."))?.content,
	);
	expect(prompt).toContain("A red square.");
	expect(prompt).not.toContain('"type":"image"');
}

it("describes a pasted image in an idle user-invoked skill for the text-only model", async () => {
	const { session, mock, visionCalls } = setup();
	await session.promptCustomMessage(skill);
	expect(visionCalls).toHaveLength(1);
	expectDescribedSkill(mock.calls[0]?.context.messages);
	// The transcript keeps the image itself.
	expect(session.messages.at(0)).toMatchObject({ role: "custom", content: [{ type: "text" }, { type: "image" }] });
});

it("drops an image-bearing skill when aborted while its image is normalized", async () => {
	const { session, mock, visionCalls } = setup();
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
		if (!images?.length) return images;
		started.resolve();
		await release.promise;
		return images;
	});

	const dispatched = session.promptCustomMessage(skill);
	await started.promise;
	await session.abort();
	release.resolve();
	await dispatched;
	await session.waitForIdle();

	expect(mock.calls).toHaveLength(0);
	expect(visionCalls).toHaveLength(0);
	expect(session.messages).toHaveLength(0);
});

it("describes a queued user-invoked skill image when it is delivered", async () => {
	const { session, mock, visionCalls } = setup();
	await session.withQueueDrainPaused(async () => {
		await session.promptCustomMessage(skill, { streamingBehavior: "followUp", queueOnly: true });
		expect(session.getQueuedMessages().followUp).toHaveLength(1);
		expect(visionCalls).toHaveLength(0);
	});
	await session.waitForIdle();
	expect(visionCalls).toHaveLength(1);
	expectDescribedSkill(mock.calls[0]?.context.messages);
});

it.each(["idle", "queued"] as const)("sends a video pasted into an %s skill as a video", async mode => {
	const clip = path.join(h.dir.path(), "clip.mp4");
	await Bun.write(clip, "video bytes");
	const sheet: ImageContent = { type: "image", data: PNG, mimeType: "image/png" };
	const { session, mock } = h.create({
		model: getBundledModel("google", "gemini-4-neon")!,
		mock: { handler: () => ({ content: ["done"] }) },
		agent: { convertToLlm },
		settings: Settings.isolated({ "compaction.enabled": false }),
		toolRegistry: new Map(),
	});
	const withVideo: typeof skill = {
		...skill,
		content: [
			{ type: "text", text: "Expanded skill. What happens in the clip?" },
			tagImageAttachmentSource(sheet, clip, "video", { metadata: { durationSeconds: 4 } }),
		],
	};
	if (mode === "idle") await session.promptCustomMessage(withVideo);
	else {
		await session.withQueueDrainPaused(async () => {
			await session.promptCustomMessage(withVideo, { streamingBehavior: "followUp", queueOnly: true });
		});
	}
	await session.waitForIdle();

	const sent = mock.calls[0]!.context.messages.find(
		message => message.role === "user" && JSON.stringify(message.content).includes("Expanded skill."),
	);
	expect(Array.isArray(sent?.content) ? sent.content[1] : undefined).toMatchObject({
		type: "video",
		mimeType: "video/mp4",
		metadata: { durationSeconds: 4 },
	});

	// Rewinding matches a prompt's companions by its timestamp: the draft gets a video back, not its contact sheet.
	const prompt = session.sessionManager.getBranch().find(entry => entry.type === "custom_message" && entry.display);
	const { editorImages } = await session.navigateTree(prompt!.id);
	expect(imageAttachmentSource(editorImages![0]!)).toMatchObject({ kind: "video", path: clip });
});

it("gives a skill's video its own ID when an earlier prompt already attached one", async () => {
	const { session, mock } = h.create({
		model: getBundledModel("google", "gemini-4-neon")!,
		mock: { handler: () => ({ content: ["done"] }) },
		agent: { convertToLlm },
		settings: Settings.isolated({ "compaction.enabled": false }),
		toolRegistry: new Map(),
	});
	const video = async (name: string) => {
		const clip = path.join(h.dir.path(), name);
		await Bun.write(clip, name);
		return tagImageAttachmentSource({ type: "image", data: PNG, mimeType: "image/png" }, clip, "video", {
			metadata: { durationSeconds: 60 },
		});
	};
	await session.prompt("What is in this?", { images: [await video("typed.mp4")] });
	await session.promptCustomMessage({
		...skill,
		content: [{ type: "text", text: "Expanded skill." }, await video("skill.mp4")],
	});
	await session.waitForIdle();
	const ids = mock.calls
		.at(-1)!
		.context.messages.flatMap(message =>
			message.role === "user" && Array.isArray(message.content) ? message.content : [],
		)
		.flatMap(block => (block.type === "video" ? [block.videoId] : []));
	expect(ids).toEqual(["vid_1", "vid_2"]);

	// Compaction and pruning count one stored message at a time: a video must not cost only its contact sheet there.
	const tokenizer = session.agent.tokenizer;
	session.getContextBreakdown();
	const stored = session.messages.filter(
		message =>
			(message.role === "user" || message.role === "custom") &&
			Array.isArray(message.content) &&
			message.content.some(block => block.type === "image"),
	);
	const sheet = tokenizer.countMessage({
		role: "user",
		content: [{ type: "image", data: PNG, mimeType: "image/png" }],
		timestamp: 0,
	});
	expect(stored).toHaveLength(2);
	for (const message of stored) expect(tokenizer.countMessage(message)).toBeGreaterThan(sheet * 10);
});

it("compacts before sending a prompt whose video would not fit, not one the size of its contact sheet", async () => {
	const clip = path.join(h.dir.path(), "long.mp4");
	await Bun.write(clip, "video bytes");
	const video = (durationSeconds: number) =>
		tagImageAttachmentSource({ type: "image", data: PNG, mimeType: "image/png" }, clip, "video", {
			metadata: { durationSeconds },
		});
	const { session, mock } = h.create({
		model: { ...getBundledModel("google", "gemini-4-neon")!, contextWindow: 200_000 },
		mock: { handler: () => ({ content: ["done"] }) },
		agent: { convertToLlm },
		settings: Settings.isolated({
			"compaction.enabled": true,
			"compaction.asyncEnabled": false,
			"compaction.methodOrder": ["soft"],
		}),
		toolRegistry: new Map(),
	});
	/** How many requests the model had seen when each compaction began. */
	const compactions: number[] = [];
	session.subscribe(event => {
		if (event.type === "auto_compaction_start") compactions.push(mock.calls.length);
	});
	await session.prompt("earlier work ".repeat(2_000));
	await session.prompt("a short clip", { images: [video(5)] });
	expect(compactions).toEqual([]);

	// An hour of video is several times the window; its contact sheet is a few hundred tokens.
	await session.prompt("the whole recording", { images: [video(3_600)] });
	expect(compactions[0]).toBe(2);
});
