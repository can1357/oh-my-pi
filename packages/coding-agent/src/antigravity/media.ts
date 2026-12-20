import { chmodSync, constants, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { AudioContent, ImageContent, TextContent, VideoReferenceContent } from "@oh-my-pi/pi-ai";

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

function stageFile(dir: string, index: number, part: Exclude<PromptPart, TextContent>) {
	const mime = part.mimeType.split(";", 1)[0].trim().toLowerCase();
	const extension = extensions[mime];
	if (!extension || !mime.startsWith(`${part.type}/`)) throw new Error(`Unsupported attachment type: ${mime}.`);
	const path = join(dir, `${part.type}-${index}.${extension}`);
	if (part.type === "video") {
		if (!isAbsolute(part.sourcePath)) throw new Error("Attach a local video file or provide a preview.");
		copyFileSync(part.sourcePath, path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
		chmodSync(path, 0o600);
	} else {
		const bytes = Buffer.from(part.data, "base64");
		if (!bytes.length) throw new Error("The attachment is empty.");
		writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
	}
	return path;
}

export function materializePrompt(parts: PromptPart[]) {
	const texts: string[] = [];
	let dir: string | undefined;
	try {
		for (const part of parts) {
			if (part.type === "text") {
				if (part.text.trim()) texts.push(part.text);
				continue;
			}
			dir ??= mkdtempSync(join(tmpdir(), "agy-attachment-"));
			if (part.type === "video" && part.preview && !isAbsolute(part.sourcePath)) {
				texts.push(`[Video preview only: ${stageImage(dir, texts.length, part.preview)}]`);
			} else {
				const path = stageFile(dir, texts.length, part);
				const rate = part.type === "audio" && part.format?.sampleRate;
				texts.push(`[Attached ${part.type}${rate ? `, ${rate} Hz` : ""}: ${path}]`);
			}
		}
		return { text: texts.join("\n\n"), dir };
	} catch (error) {
		if (dir) rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}
