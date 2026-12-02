/**
 * Video source paths must reach the model without appearing in the visible user bubble:
 * the user sees `[Video #N]` plus the contact sheet; a hidden, user-attributed companion
 * gives the agent the original path for `read` frame selectors.
 */
import { expect, it } from "bun:test";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createVideoPreviewImage, videoPreviewSource } from "@oh-my-pi/pi-coding-agent/utils/video-preview";
import { useSessionHarness } from "./helpers/agent-session-9";

const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const SOURCE_PATH = "/tmp/private-project/demo.mp4";
const h = useSessionHarness();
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
