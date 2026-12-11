import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { convertToLlm, stripImagesFromMessage } from "@oh-my-pi/pi-coding-agent/session/messages";

const png = (data: string = "iVBORw0KGgo"): ImageContent => ({ type: "image", data, mimeType: "image/png" });
const text = (value: string): TextContent => ({ type: "text", text: value });

describe("stripImagesFromMessage", () => {
	it.each([
		[
			[text("look at"), png("a"), text("and"), png("b")],
			[text("look at"), text("and")],
		],
		[[png(), png()], [text("[image removed]")]],
	] as const)("strips user images while retaining text (or a placeholder)", (content, expected) => {
		const message: AgentMessage = { role: "user", content: [...content], timestamp: 0 };
		expect(stripImagesFromMessage(message)).toBe(2);
		expect(message.content).toEqual([...expected]);
	});

	it("preserves text-only structured and legacy user messages", () => {
		for (const content of [[text("hi")], "legacy"] as const) {
			const input = typeof content === "string" ? content : [...content];
			const message: AgentMessage = { role: "user", content: input, timestamp: 0 };
			expect(stripImagesFromMessage(message)).toBe(0);
			expect(message.content).toBe(input);
		}
	});

	it("strips images from tool result content AND details.images, summing the count", () => {
		const message: AgentMessage = {
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "generate_image",
			content: [text("generated"), png("inline")],
			details: { images: [png("hidden-1"), png("hidden-2")], imageCount: 2 },
			isError: false,
			timestamp: 0,
		};

		const removed = stripImagesFromMessage(message);

		expect(removed).toBe(3);
		expect(message.content).toEqual([text("generated")]);
		const details = message.details as { images: ImageContent[]; imageCount: number };
		expect(details.images).toEqual([]);
		expect(details.imageCount).toBe(2); // unrelated detail fields stay intact
	});

	it("preserves manual Bash images in model context and strips them when requested", () => {
		const message: AgentMessage = {
			role: "bashExecution",
			command: "remote-image-command",
			output: "done",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			images: [png("bash-image")],
			timestamp: 0,
		};

		const converted = convertToLlm([message]);
		expect(converted[0]?.content).toEqual([
			expect.objectContaining({ type: "text", text: expect.stringContaining("remote-image-command") }),
			png("bash-image"),
		]);

		expect(stripImagesFromMessage(message)).toBe(1);
		expect(message.images).toBeUndefined();
	});

	it("clears fileMention image attachments without dropping other file fields", () => {
		const message: AgentMessage = {
			role: "fileMention",
			files: [
				{ path: "a.txt", content: "alpha\nbeta\n", lineCount: 2 },
				{ path: "b.png", content: "", image: png("attached"), byteSize: 1024 },
			],
			timestamp: 0,
		};

		const removed = stripImagesFromMessage(message);

		expect(removed).toBe(1);
		expect(message.files[0]).toEqual({ path: "a.txt", content: "alpha\nbeta\n", lineCount: 2 });
		expect(message.files[1]).toEqual({ path: "b.png", content: "", image: undefined, byteSize: 1024 });
	});
});
