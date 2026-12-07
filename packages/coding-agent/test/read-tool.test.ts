import { expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

it("resolves registered image attachments and lists their URIs for unknown ids", async () => {
	using dir = TempDir.createSync("@read-attachment-");
	const sourcePath = dir.join("original.png");
	await Bun.write(sourcePath, Buffer.from(TINY_PNG_BASE64, "base64"));
	const image: ImageContent = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" };
	const session: ToolSession = {
		cwd: dir.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "images.noAutoResize": true }),
		getImageAttachments: () => [{ label: "Image #1", uri: "attachment://1", image, sourcePath }],
	};
	const tool = new ReadTool(session);
	const attachment = await tool.execute("attachment", { path: "attachment://1" });
	const file = await tool.execute("file", { path: sourcePath });
	expect(attachment.content).toEqual(file.content);
	expect(attachment.content).toContainEqual(image);
	await expect(tool.execute("missing", { path: "attachment://2" })).rejects.toThrow(
		"Could not resolve image attachment 'attachment://2'. Available attachment URIs: attachment://1.",
	);
});
