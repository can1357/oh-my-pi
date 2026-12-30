import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import { isBlobRef } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { CURRENT_SESSION_VERSION, type SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MAX_PERSIST_CHARS } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import { encodeWav } from "@oh-my-pi/pi-coding-agent/tts/wav";
import { generateFileMentionMessages } from "@oh-my-pi/pi-coding-agent/utils/file-mentions";
import { useTempAgentDir, writeJsonl } from "../helpers/session-dirs-3";

const dirs = useTempAgentDir("omp-file-mention-media-");

function replayBlocks(session: SessionManager) {
	return convertToLlm(session.buildSessionContext().messages).flatMap(message =>
		(message.role === "user" || message.role === "developer") && Array.isArray(message.content)
			? message.content
			: [],
	);
}

it("replays large @path media byte-for-byte after reopening without the source", async () => {
	const wav = path.join(dirs.cwd, "clip.wav");
	await Bun.write(wav, encodeWav(new Float32Array(225_000), 16_000));
	const [mention] = await generateFileMentionMessages(["clip.wav"], dirs.cwd);
	const audio = mention?.files[0]?.audio;
	if (!mention || !audio) throw new Error("Expected the WAV to become a native audio attachment");
	expect(audio.data.length).toBeGreaterThan(MAX_PERSIST_CHARS);
	const image: ImageContent = { type: "image", mimeType: "image/png", data: Buffer.alloc(450_000, 135).toBase64() };
	mention.files.push({ path: "diagram.png", content: "", image });

	const sessionDir = path.join(dirs.cwd, "sessions");
	const session = SessionManager.create(dirs.cwd, sessionDir);
	session.appendMessage({ role: "user", content: "@clip.wav @diagram.png", timestamp: 1 });
	const mentionId = session.appendMessage(mention);
	await session.ensureOnDisk();
	await session.close();

	const sessionFile = session.getSessionFile()!;
	const { entries } = await loadSessionFile(sessionFile);
	const stored = entries.find(entry => entry.type !== "session" && entry.id === mentionId);
	if (stored?.type !== "message" || stored.message.role !== "fileMention") throw new Error("Expected a saved mention");
	expect(isBlobRef(stored.message.files[0]?.audio?.data ?? "")).toBe(true);
	expect(isBlobRef(stored.message.files[1]?.image?.data ?? "")).toBe(true);
	await fs.unlink(wav);

	const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
	try {
		expect(replayBlocks(resumed).filter(block => block.type === "audio" || block.type === "image")).toEqual([
			audio,
			image,
		]);
	} finally {
		await resumed.close();
	}
});

it("replays text and intact audio but not attachments truncated by older releases", async () => {
	const notice = "\n\n[Session persistence truncated large content]";
	const damaged = "A".repeat(500_000 - notice.length) + notice;
	const audio: AudioContent = {
		type: "audio",
		mimeType: "audio/wav",
		data: encodeWav(new Float32Array(16), 16_000).toBase64(),
	};
	const mention: SessionMessageEntry = {
		type: "message",
		id: "mention",
		parentId: null,
		timestamp: new Date(0).toISOString(),
		message: {
			role: "fileMention",
			timestamp: 1,
			files: [
				{ path: "old.wav", content: "Original recording details", audio: { ...audio, data: damaged } },
				{ path: "old.png", content: "", image: { type: "image", mimeType: "image/png", data: damaged } },
				{ path: "short.wav", content: "", audio },
			],
		},
	};
	const sessionFile = await writeJsonl(path.join(dirs.cwd, "legacy.jsonl"), [
		{
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "legacy",
			cwd: dirs.cwd,
			timestamp: mention.timestamp,
		},
		mention,
	]);

	const resumed = await SessionManager.open(sessionFile, dirs.cwd, undefined, { suppressBreadcrumb: true });
	try {
		resumed.appendMessage({
			role: "user",
			content: [{ type: "text", text: "A text-only follow-up" }],
			timestamp: 2,
		});
		const blocks = replayBlocks(resumed);
		expect(blocks.filter(block => block.type === "audio" || block.type === "image")).toEqual([audio]);
		const text = blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).toContain('<file path="old.wav">\nOriginal recording details\n</file>');
		expect(text).toContain('<file path="old.png">');
		expect(text).toContain("A text-only follow-up");
	} finally {
		await resumed.close();
	}
});
