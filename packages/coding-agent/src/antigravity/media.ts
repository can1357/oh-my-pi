import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AudioContent, ImageContent, TextContent, VideoReferenceContent } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import attachmentTemplate from "./attachment.md" with { type: "text" };

export type PromptPart = TextContent | ImageContent | AudioContent | VideoReferenceContent;
const extensions: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/bmp": "bmp",
	"image/svg+xml": "svg",
	"image/tiff": "tiff",
	"image/heic": "heic",
	"image/heif": "heif",
	"audio/mpeg": "mp3",
	"audio/mp3": "mp3",
	"audio/mp4": "m4a",
	"audio/wav": "wav",
	"audio/x-wav": "wav",
	"audio/ogg": "ogg",
	"audio/webm": "webm",
	"audio/flac": "flac",
	"audio/aac": "aac",
	"audio/pcm": "pcm",
	"video/mp4": "mp4",
	"video/quicktime": "mov",
	"video/webm": "webm",
	"video/x-msvideo": "avi",
};

export function stageImage(dir: string, index: number, image: { data: string; mimeType: string }) {
	return stageFile(dir, index, { type: "image", data: image.data, mimeType: image.mimeType });
}

async function stageFile(dir: string, index: number, part: Exclude<PromptPart, TextContent>) {
	const mime = part.mimeType.split(";", 1)[0].trim().toLowerCase();
	const extension = extensions[mime];
	if (!extension || !mime.startsWith(`${part.type}/`)) throw new Error(`Unsupported attachment type: ${mime}.`);
	const file = path.join(dir, `${part.type}-${index}.${extension}`);
	if (part.type === "video") {
		if (!path.isAbsolute(part.sourcePath)) throw new Error("Attach a local video file or provide a preview.");
		await fs.copyFile(part.sourcePath, file, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
		await fs.chmod(file, 0o600);
	} else {
		const bytes = Buffer.from(part.data, "base64");
		if (!bytes.length) throw new Error("The attachment is empty.");
		await fs.writeFile(file, bytes, { flag: "wx", mode: 0o600 });
	}
	return file;
}

export async function materializePrompt(parts: PromptPart[], replayEnd: number) {
	const texts: string[] = [];
	let replay = "";
	let dir: string | undefined;
	try {
		for (const [index, part] of parts.entries()) {
			if (index === replayEnd && replayEnd > 0) {
				replay = texts.join("\n\n");
				texts.length = 0;
			}
			if (part.type === "text") {
				if (part.text.trim()) texts.push(part.text);
				continue;
			}
			dir ??= await fs.mkdtemp(path.join(os.tmpdir(), "agy-attachment-"));
			const preview = part.type === "video" && !path.isAbsolute(part.sourcePath) ? part.preview : undefined;
			const target = preview ? await stageImage(dir, index, preview) : await stageFile(dir, index, part);
			texts.push(
				prompt
					.render(attachmentTemplate, {
						preview: Boolean(preview),
						type: part.type,
						rate: part.type === "audio" && part.format?.sampleRate,
						path: target,
					})
					.trimEnd(),
			);
		}
		return { text: texts.join("\n\n"), replay, dir };
	} catch (error) {
		if (dir) await fs.rm(dir, { recursive: true, force: true });
		throw error;
	}
}
