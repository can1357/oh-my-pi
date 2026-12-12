import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
	AudioContent,
	Context,
	ImageContent,
	Model,
	VideoDataContent,
	VideoReferenceContent,
} from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { LiveImageUrlService } from "@oh-my-pi/pi-coding-agent/blob-broker/live-service";
import { ProviderFileCache } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-file-types";
import { ProviderFileManager } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files";
import { createGeminiProviderFileClient } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files-gemini";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import {
	fitAbortAndRestoreQueueResponse,
	fitRemoveQueuedMessageResponse,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { resolveBlobRefsInEntriesSync } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { prepareEntryForPersistence } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { renderAttachmentSourceNotice } from "@oh-my-pi/pi-coding-agent/session/attachment-source-notice";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { toRestoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import {
	MediaSizeLimitError,
	normalizeProviderContextMediaForModel,
	parseAudioSelector,
	prepareAudioBuffer,
	probeAudio,
	sliceAudioBuffer,
	splitAudioReadTarget,
	transcodeAudioToFormat,
} from "@oh-my-pi/pi-coding-agent/utils/audio";
import {
	MAX_GEMINI_MEDIA_UPLOAD_BYTES,
	MAX_INLINE_MEDIA_BYTES,
	mediaCeilingBytesForModel,
	probeVideo,
	sliceVideoBuffer,
} from "@oh-my-pi/pi-coding-agent/utils/video";
import { $which, removeWithRetries } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, InitializeRequest } from "@oh-my-pi/pi-utils/acp";

const hasFfmpeg = Boolean($which("ffmpeg") && $which("ffprobe"));

function geminiModel(): Model<"google-generative-ai"> {
	return buildModel({
		id: "gemini-4-neon",
		name: "gemini-4-neon",
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		reasoning: true,
		input: ["text", "image", "audio", "video"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	});
}

function openrouterGeminiModel(): Model<"openrouter"> {
	return buildModel({
		id: "google/gemini-4-neon",
		name: "google/gemini-4-neon",
		api: "openrouter",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: true,
		input: ["text", "image", "audio", "video"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	});
}

function readSession(testDir: string, activeModel: Model): ToolSession {
	const sessionFile = path.join(testDir, "session.jsonl");
	return {
		cwd: testDir,
		hasUI: false,
		getSessionFile: () => sessionFile,
		getArtifactsDir: () => path.join(testDir, "artifacts"),
		getSessionSpawns: () => null,
		getActiveModel: () => activeModel,
		settings: Settings.isolated({ "images.noAutoResize": true }),
	} as unknown as ToolSession;
}

async function runTestFfmpeg(args: string[]): Promise<void> {
	const child = Bun.spawn(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stderr, exit] = await Promise.all([new Response(child.stderr).text(), child.exited]);
	if (exit !== 0) throw new Error(`ffmpeg failed (${exit}): ${stderr}`);
}

describe.skipIf(!hasFfmpeg)("audio utils and ReadTool audio/video contracts", () => {
	let testDir: string;
	let mp4Path: string;
	let mkvPath: string;
	let mp3Path: string;
	let wavPath: string;
	let oggPath: string;
	let audioWebmPath: string;
	let audioMp4Path: string;
	let coverArtMp4Path: string;

	beforeAll(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-media-contracts-"));
		mp4Path = path.join(testDir, "clip.mp4");
		mkvPath = path.join(testDir, "clip.mkv");
		mp3Path = path.join(testDir, "tone.mp3");
		wavPath = path.join(testDir, "tone.wav");
		oggPath = path.join(testDir, "tone.ogg");
		audioWebmPath = path.join(testDir, "audio-only.webm");
		audioMp4Path = path.join(testDir, "audio-only.mp4");
		coverArtMp4Path = path.join(testDir, "podcast-cover.mp4");
		const coverPngPath = path.join(testDir, "cover.png");
		await runTestFfmpeg([
			"-f",
			"lavfi",
			"-i",
			"testsrc=duration=4:size=160x120:rate=10",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=440:duration=4",
			"-pix_fmt",
			"yuv420p",
			"-c:v",
			"libx264",
			"-c:a",
			"aac",
			"-shortest",
			mp4Path,
		]);
		await runTestFfmpeg(["-i", mp4Path, "-c", "copy", mkvPath]);
		await runTestFfmpeg([
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=523:duration=3",
			"-c:a",
			"libmp3lame",
			"-b:a",
			"64k",
			mp3Path,
		]);
		await runTestFfmpeg([
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=440:duration=2:sample_rate=48000",
			"-ac",
			"2",
			wavPath,
		]);
		await runTestFfmpeg(["-f", "lavfi", "-i", "sine=frequency=659:duration=3", oggPath]);
		await runTestFfmpeg(["-f", "lavfi", "-i", "sine=frequency=330:duration=2", "-vn", audioWebmPath]);
		await runTestFfmpeg(["-f", "lavfi", "-i", "sine=frequency=330:duration=2", "-vn", "-c:a", "aac", audioMp4Path]);
		await runTestFfmpeg([
			"-f",
			"lavfi",
			"-i",
			"testsrc=duration=1:size=64x64:rate=5",
			"-frames:v",
			"1",
			coverPngPath,
		]);
		await runTestFfmpeg([
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=440:duration=2",
			"-i",
			coverPngPath,
			"-map",
			"0:a",
			"-map",
			"1:v",
			"-c:a",
			"aac",
			"-c:v",
			"png",
			"-disposition:v:0",
			"attached_pic",
			coverArtMp4Path,
		]);
	});

	afterAll(async () => {
		await removeWithRetries(testDir);
	});

	it("parses selectors, probes, slices, and transcodes audio for OpenRouter format constraints", async () => {
		expect(parseAudioSelector("0:01-0:02.5")).toEqual({ startSec: 1, endSec: 2.5, raw: "0:01-0:02.5" });
		expect(parseAudioSelector("grid")).toBeNull();
		expect(splitAudioReadTarget(`${oggPath}:0.5-1.5`)).toEqual({ path: oggPath, sel: "0.5-1.5" });
		expect(splitAudioReadTarget(`${testDir}/notes.txt:1-2`)).toBeNull();

		const meta = await probeAudio(mp3Path);
		expect(meta.durationSec).toBeGreaterThan(2.5);
		expect(meta.sampleRate).toBeGreaterThan(0);

		const sliced = await sliceAudioBuffer(mp3Path, 0.5, 1.5);
		expect(sliced.buffer.length).toBeGreaterThan(0);
		expect(sliced.mimeType).toBe("audio/mpeg");

		const oggBytes = Buffer.from(await Bun.file(oggPath).bytes());
		const mp3Bytes = Buffer.from(await Bun.file(mp3Path).bytes());
		const wav = await transcodeAudioToFormat(oggBytes, "audio/ogg", "wav");
		expect(wav.mimeType).toBe("audio/wav");
		expect(wav.data.subarray(0, 4).toString("ascii")).toBe("RIFF");

		const context: Context = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "audio", data: oggBytes.toBase64(), mimeType: "audio/ogg", durationSeconds: 3 },
						{ type: "audio", data: mp3Bytes.toBase64(), mimeType: "audio/mpeg", durationSeconds: 3 },
					],
					timestamp: 1,
				},
			],
		};

		const untouched = await normalizeProviderContextMediaForModel(context, geminiModel());
		expect(untouched).toBe(context);
		const imageOnlyOpenRouter = buildModel({
			id: "anthropic/claude-sonnet-4.6",
			name: "anthropic/claude-sonnet-4.6",
			api: "openrouter",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		});
		expect(await normalizeProviderContextMediaForModel(context, imageOnlyOpenRouter)).toBe(context);

		const normalized = await normalizeProviderContextMediaForModel(context, openrouterGeminiModel());
		const msg = normalized.messages[0];
		if (msg?.role !== "user" || !Array.isArray(msg.content)) throw new Error("expected normalized user content");
		const [transcodedOgg, keptMp3] = msg.content;
		expect(transcodedOgg).toMatchObject({ type: "audio", mimeType: "audio/mpeg", durationSeconds: 3 });
		expect(Buffer.from((transcodedOgg as AudioContent).data, "base64").length).toBeGreaterThan(0);
		expect(keptMp3).toMatchObject({ type: "audio", mimeType: "audio/mpeg", data: mp3Bytes.toBase64() });

		const wavOnlyModel = buildModel({
			id: "wav-only-model",
			name: "wav-only-model",
			api: "openai-completions",
			provider: "custom",
			baseUrl: "https://example.invalid/v1",
			reasoning: false,
			input: ["text", "audio"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
			compat: { openaiAudioFormats: ["wav"] },
		});
		const wavNormalized = await normalizeProviderContextMediaForModel(context, wavOnlyModel);
		const wavMsg = wavNormalized.messages[0];
		if (wavMsg?.role !== "user" || !Array.isArray(wavMsg.content)) throw new Error("expected wav user content");
		const [wavOgg] = wavMsg.content;
		expect(wavOgg).toMatchObject({ type: "audio", mimeType: "audio/wav", durationSeconds: 3 });
		expect(
			Buffer.from((wavOgg as AudioContent).data, "base64")
				.subarray(0, 4)
				.toString("ascii"),
		).toBe("RIFF");
	});

	it("returns native video/audio blocks for native models and falls back for vision-only models", async () => {
		const nativeRead = new ReadTool(readSession(testDir, geminiModel()));

		const wholeVideo = await nativeRead.execute("read-v", { path: mp4Path });
		const videoBlock = wholeVideo.content.find((c): c is VideoDataContent => c.type === "video_data");
		expect(videoBlock).toBeDefined();
		expect(videoBlock?.mimeType).toBe("video/mp4");
		expect(videoBlock?.hasAudio).toBe(true);
		expect(videoBlock?.durationSeconds).toBeGreaterThan(3);
		expect(videoBlock?.fps).toBeUndefined();

		const clippedVideo = await nativeRead.execute("read-v-clip", { path: `${mp4Path}:1-3` });
		const clipBlock = clippedVideo.content.find((c): c is VideoDataContent => c.type === "video_data");
		expect(clipBlock).toBeDefined();
		expect(clipBlock?.startOffsetSec).toBeUndefined();
		expect(clipBlock?.endOffsetSec).toBeUndefined();
		expect(clipBlock?.durationSeconds).toBeCloseTo(2, 1);
		expect(clipBlock?.fps).toBeUndefined();

		const gridVideo = await nativeRead.execute("read-v-grid", { path: `${mp4Path}:grid` });
		expect(gridVideo.content.some(c => c.type === "video_data" || c.type === "video")).toBe(false);
		expect(gridVideo.content.some(c => c.type === "image" && c.mimeType === "image/png")).toBe(true);

		const webmAudio = await nativeRead.execute("read-webm-audio", { path: audioWebmPath });
		expect(webmAudio.content.some(c => c.type === "video_data" || c.type === "video")).toBe(false);
		expect(webmAudio.content.some(c => c.type === "audio" && c.mimeType === "audio/webm")).toBe(true);

		const wholeAudio = await nativeRead.execute("read-a", { path: mp3Path });
		expect(wholeAudio.content.some(c => c.type === "audio" && c.mimeType === "audio/mpeg")).toBe(true);

		const clippedAudio = await nativeRead.execute("read-a-clip", { path: `${mp3Path}:0-1` });
		const audioClip = clippedAudio.content.find((c): c is AudioContent => c.type === "audio");
		expect(audioClip?.type).toBe("audio");
		expect(audioClip?.durationSeconds).toBeCloseTo(1, 1);

		const visionOnlyModel = createMockModel({ id: "vision-only" });
		visionOnlyModel.input.push("image");
		const visionOnlyRead = new ReadTool(readSession(testDir, visionOnlyModel));

		const fallbackVideo = await visionOnlyRead.execute("read-v-fallback", { path: mp4Path });
		expect(fallbackVideo.content.some(c => c.type === "video_data" || c.type === "video")).toBe(false);
		expect(fallbackVideo.content.some(c => c.type === "image" && c.mimeType === "image/png")).toBe(true);

		await expect(visionOnlyRead.execute("read-v-range", { path: `${mp4Path}:1-3` })).rejects.toThrow(
			/requires native video input/,
		);

		const fallbackAudio = await visionOnlyRead.execute("read-a-fallback", { path: mp3Path });
		expect(fallbackAudio.content.some(c => c.type === "audio")).toBe(false);
		expect(fallbackAudio.content.find(c => c.type === "text")?.text).toContain("does not support native audio input");

		const mp4Audio = await nativeRead.execute("read-mp4-audio", { path: audioMp4Path });
		const mp4AudioBlock = mp4Audio.content.find((c): c is AudioContent => c.type === "audio");
		expect(mp4Audio.content.some(c => c.type === "video_data" || c.type === "video")).toBe(false);
		expect(mp4AudioBlock?.mimeType).toBe("audio/mp4");

		await expect(sliceAudioBuffer(mp3Path, 0, 1, 64)).rejects.toThrow(/exceeds/);
		await expect(sliceVideoBuffer(mp4Path, 0, 1, 64)).rejects.toThrow(/exceeds/);
	});

	it("materializes video attachments for native video models, preserves gpt-6.3-astra references, and falls back to contact sheets", async () => {
		const preview: ImageContent = { type: "image", data: "cG5n", mimeType: "image/png" };
		const meta = await probeVideo(mp4Path);
		const tagged = tagImageAttachmentSource(preview, mp4Path, "video", {
			metadata: {
				durationSeconds: meta.durationSec,
				width: meta.width,
				height: meta.height,
				sourceFps: meta.fps,
				hasAudio: meta.audioCodec !== undefined,
			},
		});
		const notice = renderAttachmentSourceNotice(tagged, 1);
		expect(notice?.details.videoMetadata?.durationSeconds).toBeGreaterThan(3);
		const history: AgentMessage[] = [
			{
				role: "custom",
				customType: notice!.customType,
				content: notice!.content,
				details: notice!.details,
				display: false,
				attribution: "user",
				timestamp: 1,
			},
			{
				role: "user",
				content: [{ type: "text", text: "Check clip" }, tagged],
				timestamp: 2,
			},
		];

		const gemini = geminiModel();
		const geminiLlm = convertToLlm(history, gemini);
		const materialized = await normalizeProviderContextMediaForModel({ messages: geminiLlm }, gemini);
		const gemUser = materialized.messages.find(m => m.role === "user");
		expect(gemUser && Array.isArray(gemUser.content) ? gemUser.content[1] : undefined).toMatchObject({
			type: "video_data",
			mimeType: "video/mp4",
			sourcePath: mp4Path,
			preview,
			hasAudio: true,
		});

		const astra = buildModel({
			id: "gpt-6.3-astra",
			name: "gpt-6.3-astra",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			input: ["text", "image", "audio"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
			compat: { supportsVideoRead: true },
		});
		const astraNormalized = await normalizeProviderContextMediaForModel(
			{ messages: convertToLlm(history, astra) },
			astra,
		);
		const astraUser = astraNormalized.messages.find(m => m.role === "user");
		expect(astraUser && Array.isArray(astraUser.content) ? astraUser.content[1] : undefined).toMatchObject({
			type: "video",
			sourcePath: mp4Path,
			preview,
		});

		const claude = buildModel({
			id: "claude-sonnet-4-6",
			name: "claude-sonnet-4-6",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		});
		const claudeLlm = convertToLlm(history, claude);
		const claudeUser = claudeLlm.find(m => m.role === "user");
		expect(claudeUser && Array.isArray(claudeUser.content) ? claudeUser.content[1] : undefined).toEqual(tagged);

		// Missing backing file leaves VideoReferenceContent + preview untouched so vision-guard degrades cleanly.
		const missingRef: VideoReferenceContent = {
			type: "video",
			videoId: "vid_missing",
			sourcePath: path.join(testDir, "missing.mp4"),
			mimeType: "video/mp4",
			preview,
		};
		const missingCtx: Context = {
			messages: [{ role: "user", content: [{ type: "text", text: "watch" }, missingRef], timestamp: 3 }],
		};
		expect(await normalizeProviderContextMediaForModel(missingCtx, gemini)).toBe(missingCtx);
	});

	it("remuxes non-mp4 containers, transcodes oversized lossless audio, and excludes attached_pic streams", async () => {
		const nativeRead = new ReadTool(readSession(testDir, geminiModel()));

		const mkvRead = await nativeRead.execute("read-mkv", { path: mkvPath });
		const mkvVideo = mkvRead.content.find((c): c is VideoDataContent => c.type === "video_data");
		expect(mkvVideo).toBeDefined();
		expect(mkvVideo?.mimeType).toBe("video/mp4");

		const wavMeta = await probeAudio(wavPath);
		expect(Bun.file(wavPath).size).toBeGreaterThan(100_000);
		const rescued = await prepareAudioBuffer(wavPath, wavMeta, 64 * 1024);
		expect(rescued.mimeType).toBe("audio/mpeg");
		expect(rescued.buffer.length).toBeLessThanOrEqual(64 * 1024);

		await expect(prepareAudioBuffer(wavPath, wavMeta, 2048)).rejects.toBeInstanceOf(MediaSizeLimitError);

		const coverMeta = await probeVideo(coverArtMp4Path);
		expect(coverMeta.videoCodec).toBeUndefined();
		expect(coverMeta.hasAudio).toBe(true);
		expect(coverMeta.audioSampleRate).toBe(44100);
		expect(coverMeta.audioChannels).toBe(1);

		const coverRead = await nativeRead.execute("read-cover-mp4", { path: coverArtMp4Path });
		expect(coverRead.content.some(c => c.type === "video_data" || c.type === "video")).toBe(false);
		const coverAudio = coverRead.content.find((c): c is AudioContent => c.type === "audio");
		expect(coverAudio?.mimeType).toBe("audio/mp4");
	});

	it("allows >15 MiB video and audio reads on official Gemini when media.geminiFilesAutoUpload is enabled", async () => {
		const mp4Bytes = await Bun.file(mp4Path).bytes();
		const padSize = 16 * 1024 * 1024;
		const freeBox = Buffer.alloc(padSize);
		freeBox.writeUInt32BE(padSize, 0);
		freeBox.write("free", 4, "ascii");
		const bigMp4Path = path.join(testDir, "big-clip.mp4");
		await Bun.write(bigMp4Path, Buffer.concat([mp4Bytes, freeBox]));

		const wavBytes = Buffer.from(await Bun.file(wavPath).bytes());
		const junkChunk = Buffer.alloc(padSize);
		junkChunk.write("JUNK", 0, "ascii");
		junkChunk.writeUInt32LE(padSize - 8, 4);
		const bigWavBytes = Buffer.concat([wavBytes, junkChunk]);
		bigWavBytes.writeUInt32LE(bigWavBytes.byteLength - 8, 4);
		const bigWavPath = path.join(testDir, "big-tone.wav");
		await Bun.write(bigWavPath, bigWavBytes);

		const offRead = new ReadTool(readSession(testDir, geminiModel()));
		const offVideo = await offRead.execute("read-big-v-off", { path: bigMp4Path });
		expect(offVideo.content.some(c => c.type === "video_data")).toBe(false);
		expect(offVideo.content.some(c => c.type === "image")).toBe(true);

		const offAudio = await offRead.execute("read-big-a-off", { path: bigWavPath });
		const offAudioBlock = offAudio.content.find((c): c is AudioContent => c.type === "audio");
		expect(offAudioBlock?.mimeType).toBe("audio/mp4");

		const autoUploadSession = {
			...readSession(testDir, geminiModel()),
			settings: Settings.isolated({ "images.noAutoResize": true, "media.geminiFilesAutoUpload": true }),
		} as unknown as ToolSession;
		const onRead = new ReadTool(autoUploadSession);
		const onVideo = await onRead.execute("read-big-v-on", { path: bigMp4Path });
		expect(onVideo.content.some(c => c.type === "video_data")).toBe(true);

		const onAudio = await onRead.execute("read-big-a-on", { path: bigWavPath });
		const onAudioBlock = onAudio.content.find((c): c is AudioContent => c.type === "audio");
		expect(onAudioBlock?.mimeType).toBe("audio/wav");
	});
});

describe("Gemini Files API upload polling and persistence", () => {
	it("polls PROCESSING uploads until ACTIVE, fails on FAILED, and scopes ProviderFileManager auto-upload", async () => {
		const model = geminiModel();
		let pollCount = 0;
		const client = createGeminiProviderFileClient(
			model,
			"test-goog-key",
			async (input, init) => {
				const url = String(input);
				if (url === "https://generativelanguage.googleapis.com/upload/v1beta/files") {
					expect(init?.headers).toMatchObject({ "X-Goog-Upload-Command": "start" });
					return new Response(null, {
						status: 200,
						headers: { "X-Goog-Upload-URL": "https://upload.example/session-1" },
					});
				}
				if (url === "https://upload.example/session-1") {
					return Response.json({
						file: {
							name: "files/vid123",
							uri: "https://generativelanguage.googleapis.com/v1beta/files/vid123",
							mimeType: "video/mp4",
							state: "PROCESSING",
							expirationTime: "2099-01-01T00:00:00Z",
						},
					});
				}
				if (url === "https://generativelanguage.googleapis.com/v1beta/files/vid123") {
					pollCount++;
					return Response.json({
						name: "files/vid123",
						uri: "https://generativelanguage.googleapis.com/v1beta/files/vid123",
						mimeType: "video/mp4",
						state: pollCount === 1 ? "PROCESSING" : "ACTIVE",
						expirationTime: "2099-01-01T00:00:00Z",
					});
				}
				return new Response(null, { status: 404 });
			},
			{ pollInitialDelayMs: 0, pollMaxDelayMs: 0 },
		);
		if (!client) throw new Error("expected Gemini file client");

		const handle = await client.upload({ bytes: new Uint8Array([1, 2, 3]), mimeType: "video/mp4" });
		expect(pollCount).toBe(2);
		expect(handle).toMatchObject({
			provider: "google",
			id: "files/vid123",
			uri: "https://generativelanguage.googleapis.com/v1beta/files/vid123",
			mimeType: "video/mp4",
		});

		const failingClient = createGeminiProviderFileClient(
			model,
			"test-goog-key",
			async input => {
				const url = String(input);
				if (url.endsWith("/upload/v1beta/files")) {
					return new Response(null, {
						status: 200,
						headers: { "X-Goog-Upload-URL": "https://upload.example/fail" },
					});
				}
				if (url === "https://upload.example/fail") {
					return Response.json({
						file: {
							name: "files/bad1",
							uri: "https://generativelanguage.googleapis.com/v1beta/files/bad1",
							mimeType: "video/mp4",
							state: "PROCESSING",
							expirationTime: "2099-01-01T00:00:00Z",
						},
					});
				}
				return Response.json({
					file: {
						name: "files/bad1",
						uri: "https://generativelanguage.googleapis.com/v1beta/files/bad1",
						mimeType: "video/mp4",
						state: "FAILED",
						expirationTime: "2099-01-01T00:00:00Z",
						error: { message: "bad codec" },
					},
				});
			},
			{ pollInitialDelayMs: 0, pollMaxDelayMs: 0 },
		);
		await expect(failingClient!.upload({ bytes: new Uint8Array([1, 2, 3]), mimeType: "video/mp4" })).rejects.toThrow(
			/bad codec/,
		);

		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-pfiles-"));
		try {
			const uploadedMimeTypes: string[] = [];
			const cache = new ProviderFileCache(path.join(tempDir, "cache.json"), { saveDebounceMs: 10_000 });
			const manager = new ProviderFileManager(cache, async () => "cred-1", [
				() => ({
					provider: "google",
					supportedMediaTypes: ["image", "audio", "video_data"],
					upload: async req => {
						uploadedMimeTypes.push(req.mimeType);
						return {
							provider: "google",
							id: "files/bigvid",
							uri: "https://generativelanguage.googleapis.com/v1beta/files/bigvid",
							mimeType: req.mimeType,
							bytes: req.bytes.byteLength,
							expiresAt: Date.now() + 3_600_000,
							delete: { method: "DELETE", url: "https://generativelanguage.googleapis.com/v1beta/files/bigvid" },
						};
					},
					delete: async () => {},
				}),
			]);

			const smallAudio: AudioContent = {
				type: "audio",
				data: Buffer.alloc(10, 1).toBase64(),
				mimeType: "audio/mpeg",
			};
			const bigImage = { type: "image" as const, data: Buffer.alloc(500, 2).toBase64(), mimeType: "image/png" };
			const bigVideo: VideoDataContent = {
				type: "video_data",
				data: Buffer.alloc(200, 3).toBase64(),
				mimeType: "video/mp4",
			};
			const sourceContext: Context = {
				messages: [{ role: "user", content: [smallAudio, bigImage, bigVideo], timestamp: 1 }],
			};

			const decorated = await manager.decorateContext(sourceContext, model, {
				minBytes: 100,
				onlyTypes: ["audio", "video_data"],
			});
			expect(uploadedMimeTypes).toEqual(["video/mp4"]);
			const originalMsg = sourceContext.messages[0]!;
			const decoratedMsg = decorated.messages[0]!;
			if (originalMsg.role !== "user" || !Array.isArray(originalMsg.content)) throw new Error("expected user");
			if (decoratedMsg.role !== "user" || !Array.isArray(decoratedMsg.content)) throw new Error("expected user");
			expect((originalMsg.content[2] as VideoDataContent).providerFile).toBeUndefined();
			expect((decoratedMsg.content[0] as AudioContent).providerFile).toBeUndefined();
			expect((decoratedMsg.content[1] as { providerFile?: unknown }).providerFile).toBeUndefined();
			expect((decoratedMsg.content[2] as VideoDataContent).providerFile).toMatchObject({
				provider: "google",
				uri: "https://generativelanguage.googleapis.com/v1beta/files/bigvid",
			});

			// Calling decorateContext without onlyTypes also uploads fresh video_data even though model.input lists "video".
			const freshVideo: VideoDataContent = {
				type: "video_data",
				data: Buffer.alloc(200, 9).toBase64(),
				mimeType: "video/mp4",
			};
			const unfilteredContext: Context = {
				messages: [{ role: "user", content: [freshVideo], timestamp: 2 }],
			};
			const decoratedUnfiltered = await manager.decorateContext(unfilteredContext, model, { minBytes: 100 });
			manager.save();
			expect(uploadedMimeTypes).toEqual(["video/mp4", "video/mp4"]);
			const unfilteredMsg = decoratedUnfiltered.messages[0]!;
			if (unfilteredMsg.role !== "user" || !Array.isArray(unfilteredMsg.content)) throw new Error("expected user");
			expect((unfilteredMsg.content[0] as VideoDataContent).providerFile).toMatchObject({
				provider: "google",
				uri: "https://generativelanguage.googleapis.com/v1beta/files/bigvid",
			});
		} finally {
			await removeWithRetries(tempDir);
		}
	});

	it("starts a fresh upload when an earlier waiter aborts the in-flight upload", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-pfiles-abort-"));
		try {
			const model = geminiModel();
			const cache = new ProviderFileCache(path.join(tempDir, "cache.json"), { saveDebounceMs: 10_000 });
			let attempt = 0;
			const firstStarted = Promise.withResolvers<void>();
			const manager = new ProviderFileManager(cache, async () => "cred-abort", [
				() => ({
					provider: "google",
					supportedMediaTypes: ["image", "audio", "video_data"],
					upload: async req => {
						const current = ++attempt;
						if (current === 1) {
							firstStarted.resolve();
							const aborted = Promise.withResolvers<never>();
							req.signal?.addEventListener("abort", () => aborted.reject(new Error("aborted upload 1")), {
								once: true,
							});
							return await aborted.promise;
						}
						return {
							provider: "google",
							id: `files/attempt-${current}`,
							uri: `https://generativelanguage.googleapis.com/v1beta/files/attempt-${current}`,
							mimeType: req.mimeType,
							bytes: req.bytes.byteLength,
							expiresAt: Date.now() + 3_600_000,
							delete: {
								method: "DELETE",
								url: `https://generativelanguage.googleapis.com/v1beta/files/attempt-${current}`,
							},
						};
					},
					delete: async () => {},
				}),
			]);

			const video: VideoDataContent = {
				type: "video_data",
				data: Buffer.alloc(128, 4).toBase64(),
				mimeType: "video/mp4",
			};
			const context: Context = { messages: [{ role: "user", content: [video], timestamp: 1 }] };
			const abortController = new AbortController();
			const firstPromise = manager.decorateContext(context, model, { signal: abortController.signal });
			await firstStarted.promise;
			abortController.abort();
			await expect(firstPromise).rejects.toThrow(/aborted/i);

			const second = await manager.decorateContext(context, model);
			const msg = second.messages[0];
			if (msg?.role !== "user" || !Array.isArray(msg.content)) throw new Error("expected decorated user message");
			expect(attempt).toBe(2);
			expect((msg.content[0] as VideoDataContent).providerFile?.uri).toBe(
				"https://generativelanguage.googleapis.com/v1beta/files/attempt-2",
			);
		} finally {
			await removeWithRetries(tempDir);
		}
	});

	it("gates Gemini auto-upload by setting, handles per-request budget overflow, and restricts audio/video uploads to supported wires", async () => {
		const officialGemini = geminiModel();
		const customGemini = buildModel({
			id: "gemini-4-neon",
			name: "gemini-4-neon",
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://proxy.example.invalid/v1beta",
			reasoning: true,
			input: ["text", "image", "audio", "video"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
		});
		expect(mediaCeilingBytesForModel(officialGemini)).toBe(MAX_INLINE_MEDIA_BYTES);
		expect(mediaCeilingBytesForModel(officialGemini, { allowGeminiFilesUpload: true })).toBe(
			MAX_GEMINI_MEDIA_UPLOAD_BYTES,
		);
		expect(mediaCeilingBytesForModel(customGemini, { allowGeminiFilesUpload: true })).toBe(MAX_INLINE_MEDIA_BYTES);

		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-media-"));
		let uploadCount = 0;
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url === "https://generativelanguage.googleapis.com/upload/v1beta/files") {
				uploadCount++;
				return new Response(null, {
					status: 200,
					headers: { "X-Goog-Upload-URL": `https://upload.example/session-${uploadCount}` },
				});
			}
			if (url.startsWith("https://upload.example/session-")) {
				const idx = uploadCount;
				return Response.json({
					file: {
						name: `files/bigvid${idx}`,
						uri: `https://generativelanguage.googleapis.com/v1beta/files/bigvid${idx}`,
						mimeType: "video/mp4",
						state: "ACTIVE",
						expirationTime: "2099-01-01T00:00:00Z",
					},
				});
			}
			if (url === "https://api.openai.com/v1/files") {
				uploadCount++;
				return Response.json({
					id: `file-openai-${uploadCount}`,
					bytes: 4,
					status: "processed",
				});
			}
			return new Response(null, { status: 404 });
		}) as typeof globalThis.fetch);

		const disabledService = new LiveImageUrlService(
			Settings.isolated({ "images.urls.enabled": false }, { agentDir: tempDir }),
			() => tempDir,
			async () => "test-goog-key",
		);
		const optInService = new LiveImageUrlService(
			Settings.isolated(
				{ "images.urls.enabled": false, "media.geminiFilesAutoUpload": true },
				{ agentDir: tempDir },
			),
			() => tempDir,
			async () => "test-goog-key",
		);
		const providerFilesService = new LiveImageUrlService(
			Settings.isolated(
				{ "images.urls.enabled": true, "images.urls.backends": ["provider-files"] },
				{ agentDir: tempDir },
			),
			() => tempDir,
			async () => "test-cred",
		);
		try {
			const bigVideo: VideoDataContent = {
				type: "video_data",
				data: Buffer.alloc(16 * 1024 * 1024, 5).toBase64(),
				mimeType: "video/mp4",
			};
			const bigContext: Context = { messages: [{ role: "user", content: [bigVideo], timestamp: 1 }] };

			// Default opt-out never uploads to Gemini Files when images.urls.enabled is false.
			expect(await disabledService.decorateContext(bigContext, officialGemini)).toBe(bigContext);
			expect(uploadCount).toBe(0);

			// With media.geminiFilesAutoUpload enabled, a >20 MiB encoded video auto-uploads and keeps providerFile on fallback.
			const decoratedBig = await optInService.decorateContext(bigContext, officialGemini);
			expect(uploadCount).toBe(1);
			const bigMsg1 = decoratedBig.messages[0];
			if (bigMsg1?.role !== "user" || !Array.isArray(bigMsg1.content)) throw new Error("expected decorated message");
			expect((bigMsg1.content[0] as VideoDataContent).providerFile?.uri).toBe(
				"https://generativelanguage.googleapis.com/v1beta/files/bigvid1",
			);
			expect(await optInService.fallbackContext(decoratedBig, officialGemini)).toBe(decoratedBig);

			// Two clips individually under 15 MiB raw (~13.3M & ~14.7M base64) overflow 20 MiB combined: upload largest only.
			const mediumClip: VideoDataContent = {
				type: "video_data",
				data: Buffer.alloc(10 * 1024 * 1024, 7).toBase64(),
				mimeType: "video/mp4",
			};
			const largerClip: VideoDataContent = {
				type: "video_data",
				data: Buffer.alloc(11 * 1024 * 1024, 8).toBase64(),
				mimeType: "video/mp4",
			};
			const combinedContext: Context = {
				messages: [{ role: "user", content: [mediumClip, largerClip], timestamp: 2 }],
			};
			const decoratedCombined = await optInService.decorateContext(combinedContext, officialGemini);
			expect(uploadCount).toBe(2);
			const combinedMsg = decoratedCombined.messages[0];
			if (combinedMsg?.role !== "user" || !Array.isArray(combinedMsg.content))
				throw new Error("expected combined message");
			expect((combinedMsg.content[0] as VideoDataContent).providerFile).toBeUndefined();
			expect((combinedMsg.content[1] as VideoDataContent).providerFile?.uri).toBe(
				"https://generativelanguage.googleapis.com/v1beta/files/bigvid2",
			);

			// Combined inline restoration still exceeds budget, so fallback preserves providerFile.
			expect(await optInService.fallbackContext(decoratedCombined, officialGemini)).toBe(decoratedCombined);

			// A single 10 MiB clip fits the inline budget on fallback, restores inline, and invalidates its cached handle.
			const singleContext: Context = { messages: [{ role: "user", content: [mediumClip], timestamp: 3 }] };
			const uploadedSingle = await providerFilesService.decorateContext(singleContext, officialGemini);
			expect(uploadCount).toBe(3);
			const restoredSingle = await providerFilesService.fallbackContext(uploadedSingle, officialGemini);
			const restoredMsg = restoredSingle.messages[0];
			if (restoredMsg?.role !== "user" || !Array.isArray(restoredMsg.content))
				throw new Error("expected restored message");
			expect((restoredMsg.content[0] as VideoDataContent).providerFile).toBeUndefined();
			expect((restoredMsg.content[0] as VideoDataContent).data).toBe(mediumClip.data);

			const reuploadedSingle = await providerFilesService.decorateContext(restoredSingle, officialGemini);
			expect(uploadCount).toBe(4);
			const reuploadedMsg = reuploadedSingle.messages[0];
			if (reuploadedMsg?.role !== "user" || !Array.isArray(reuploadedMsg.content))
				throw new Error("expected reuploaded message");
			expect((reuploadedMsg.content[0] as VideoDataContent).providerFile?.uri).toBe(
				"https://generativelanguage.googleapis.com/v1beta/files/bigvid4",
			);

			// OpenAI Responses files client declares image-only wire support: never upload audio/video even if model lists them.
			const openAiAudioVideoModel = buildModel({
				id: "gpt-4.1",
				name: "GPT 4.1",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "https://api.openai.com/v1",
				reasoning: false,
				input: ["text", "image", "audio", "video"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 4096,
			});
			const mixedContext: Context = {
				messages: [
					{
						role: "user",
						content: [
							{ type: "image", data: Buffer.from([1, 2, 3]).toBase64(), mimeType: "image/png" },
							{ type: "audio", data: Buffer.from([4, 5, 6]).toBase64(), mimeType: "audio/mpeg" },
							{ type: "video_data", data: Buffer.from([7, 8, 9]).toBase64(), mimeType: "video/mp4" },
						],
						timestamp: 4,
					},
				],
			};
			const openAiDecorated = await providerFilesService.decorateContext(mixedContext, openAiAudioVideoModel);
			expect(uploadCount).toBe(5);
			const openAiMsg = openAiDecorated.messages[0];
			if (openAiMsg?.role !== "user" || !Array.isArray(openAiMsg.content)) throw new Error("expected openai msg");
			expect((openAiMsg.content[0] as { providerFile?: { id?: string } }).providerFile?.id).toBe("file-openai-5");
			expect((openAiMsg.content[1] as AudioContent).providerFile).toBeUndefined();
			expect((openAiMsg.content[2] as VideoDataContent).providerFile).toBeUndefined();
		} finally {
			disabledService.dispose();
			optInService.dispose();
			providerFilesService.dispose();
			fetchSpy.mockRestore();
			await removeWithRetries(tempDir);
		}
	});
});

describe("session persistence for native media", () => {
	it("externalizes and rehydrates large AudioContent and VideoDataContent entries losslessly", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-blob-roundtrip-"));
		try {
			const blobsDir = path.join(tempDir, "blobs");
			await fs.mkdir(blobsDir, { recursive: true });
			const blobStore = new BlobStore(blobsDir);

			const audio: AudioContent = {
				type: "audio",
				data: Buffer.alloc(1200, 7).toBase64(),
				mimeType: "audio/mpeg",
				durationSeconds: 4.5,
			};
			const video: VideoDataContent = {
				type: "video_data",
				data: Buffer.alloc(1400, 9).toBase64(),
				mimeType: "video/mp4",
				durationSeconds: 6,
				width: 320,
				height: 240,
				fps: 30,
				hasAudio: true,
			};
			const entry: SessionMessageEntry = {
				type: "message",
				id: "entry-1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: {
					role: "user",
					content: [{ type: "text", text: "review media" }, audio, video],
					timestamp: 1,
				},
			};

			const persisted = structuredClone(prepareEntryForPersistence(entry, blobStore)) as SessionMessageEntry;
			if (persisted.message.role !== "user" || !Array.isArray(persisted.message.content)) {
				throw new Error("expected user entry");
			}
			const persistedAudio = persisted.message.content[1] as AudioContent;
			const persistedVideo = persisted.message.content[2] as VideoDataContent;
			expect(persistedAudio.data.startsWith("blob:sha256:")).toBe(true);
			expect(persistedVideo.data.startsWith("blob:sha256:")).toBe(true);

			resolveBlobRefsInEntriesSync([persisted], blobStore);
			expect(persisted.message.content[1]).toEqual(audio);
			expect(persisted.message.content[2]).toEqual(video);
		} finally {
			await removeWithRetries(tempDir);
		}
	});
});

describe("queued audio restore contract", () => {
	it("restores audio blocks and metadata via toRestoredQueuedMessage", () => {
		const audio: AudioContent = {
			type: "audio",
			data: Buffer.from("audio").toBase64(),
			mimeType: "audio/mpeg",
			durationSeconds: 3,
		};
		const restored = toRestoredQueuedMessage({
			role: "user",
			content: [audio],
			timestamp: 1,
		});
		expect(restored.text).toBe("[Audio]");
		expect(restored.richText).toEqual([{ type: "audio", n: 1 }]);
		expect(restored.audios).toEqual([audio]);
	});
});

class AcpMediaTestSession {
	sessionManager: SessionManager;
	sessionId: string;
	model: Model | undefined = geminiModel();
	modelRegistry = { awaitBackgroundRefresh: async (): Promise<void> => {} };
	thinkingLevel: string | undefined;
	customCommands: [] = [];
	skills: [] = [];
	skillsSettings = { enableSkillCommands: false };
	extensionRunner = undefined;
	settings = Settings.isolated();
	readonly promptCalls: Array<{
		text: string;
		images?: ImageContent[];
		audios?: AudioContent[];
		videos?: VideoDataContent[];
	}> = [];
	readonly joinCalls: Array<{
		text: string;
		images?: ImageContent[];
		queue?: "steering" | "followUp";
		audios?: AudioContent[];
		videos?: VideoDataContent[];
	}> = [];

	constructor(cwd: string, sessionDir: string) {
		this.sessionManager = SessionManager.create(cwd, sessionDir);
		this.sessionId = this.sessionManager.getSessionId();
	}

	getAvailableModels = () => [geminiModel()];
	getAvailableThinkingLevels = () => [];
	getPlanModeState = () => undefined;
	setClientBridge = () => {};
	setMcpServerInstructionsSource = () => {};
	registerSessionChangeCallback = () => () => {};
	subscribe = () => () => {};
	refreshMCPTools = async () => {};
	prompt = async (
		text: string,
		options?: { images?: ImageContent[]; audios?: AudioContent[]; videos?: VideoDataContent[] },
	) => {
		this.promptCalls.push({
			text,
			images: options?.images,
			...(options?.audios ? { audios: options.audios } : {}),
			...(options?.videos ? { videos: options.videos } : {}),
		});
		return false;
	};
	joinActiveTurn = async (
		text: string,
		images?: ImageContent[],
		options?: { queue?: "steering" | "followUp"; audios?: AudioContent[]; videos?: VideoDataContent[] },
	) => {
		this.joinCalls.push({
			text,
			images,
			queue: options?.queue,
			...(options?.audios ? { audios: options.audios } : {}),
			...(options?.videos ? { videos: options.videos } : {}),
		});
		return true;
	};
}

describe("ACP and RPC audio/video support", () => {
	it("advertises ACP audio capability and forwards audio blocks plus audio/video resource blobs on prompts and steering", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-media-"));
		const cwd = path.join(root, "cwd");
		const abortController = new AbortController();
		try {
			await fs.mkdir(cwd, { recursive: true });
			const sessions: AcpMediaTestSession[] = [];
			const connection = {
				sessionUpdate: async () => {},
				extNotification: async () => {},
				signal: abortController.signal,
				closed: Promise.withResolvers<void>().promise,
			} as unknown as AgentSideConnection;
			const agent = new AcpAgent(
				connection,
				async sessionCwd => {
					const session = new AcpMediaTestSession(sessionCwd, path.join(root, "sessions"));
					sessions.push(session);
					return session as unknown as AgentSession;
				},
				new AcpMediaTestSession(cwd, path.join(root, "initial")) as unknown as AgentSession,
			);

			const init = await agent.initialize({ protocolVersion: 1, clientCapabilities: {} } as InitializeRequest);
			expect(init.agentCapabilities?.promptCapabilities).toEqual(
				expect.objectContaining({ image: true, audio: true }),
			);

			const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });
			const response = await agent.prompt({
				sessionId,
				prompt: [
					{ type: "text", text: "analyze these" },
					{ type: "audio", data: "QVVESU8=", mimeType: "audio/mpeg" },
					{ type: "resource", resource: { uri: "file:///voice.wav", blob: "V0FW", mimeType: "audio/wav" } },
					{ type: "resource", resource: { uri: "file:///clip.mp4", blob: "TVA0", mimeType: "video/mp4" } },
					{ type: "resource", resource: { uri: "file:///movie.mkv", blob: "TUtW", mimeType: "video/x-matroska" } },
				],
			});
			expect(response.stopReason).toBe("end_turn");
			expect(sessions[0]?.promptCalls).toEqual([
				{
					text: "analyze these\n\n[embedded resource: file:///movie.mkv]",
					images: [],
					audios: [
						{ type: "audio", data: "QVVESU8=", mimeType: "audio/mpeg" },
						{ type: "audio", data: "V0FW", mimeType: "audio/wav" },
					],
					videos: [{ type: "video_data", data: "TVA0", mimeType: "video/mp4" }],
				},
			]);

			const steering = await agent.extMethod("_session/steering", {
				sessionId,
				_meta: { steering: { queue: "followUp" } },
				prompt: [
					{ type: "audio", data: "U1RFRVI=", mimeType: "audio/mpeg" },
					{ type: "resource", resource: { uri: "file:///steer.mp4", blob: "U1RS", mimeType: "video/mp4" } },
				],
			});
			expect(steering).toEqual({ outcome: "injected", queue: "followUp" });
			expect(sessions[0]?.joinCalls).toEqual([
				{
					text: "",
					images: [],
					queue: "followUp",
					audios: [{ type: "audio", data: "U1RFRVI=", mimeType: "audio/mpeg" }],
					videos: [{ type: "video_data", data: "U1RS", mimeType: "video/mp4" }],
				},
			]);
		} finally {
			abortController.abort();
			await removeWithRetries(root);
		}
	});

	it("preserves audios and videos in RPC queue-restore responses until byte limits are exceeded", () => {
		const audio: AudioContent = { type: "audio", mimeType: "audio/wav", data: "V0FW" };
		const video: VideoDataContent = { type: "video_data", mimeType: "video/mp4", data: "TVA0" };

		const removed = { text: "draft", audios: [audio], videos: [video] };
		const fullRemoved = fitRemoveQueuedMessageResponse("rm-media", removed, Number.MAX_SAFE_INTEGER);
		const removedBytes = Buffer.byteLength(JSON.stringify(fullRemoved));
		expect(fitRemoveQueuedMessageResponse("rm-media", removed, removedBytes)).toEqual({
			id: "rm-media",
			type: "response",
			command: "remove_queued_message",
			success: true,
			data: { removed: true, audios: [audio], videos: [video] },
		});
		expect(fitRemoveQueuedMessageResponse("rm-media", removed, removedBytes - 1)).toEqual({
			id: "rm-media",
			type: "response",
			command: "remove_queued_message",
			success: true,
			data: { removed: true, imagesDropped: true },
		});

		const restored = {
			steering: [{ text: "steer clip", audios: [audio] }],
			followUp: [{ text: "follow video", videos: [video] }],
		};
		const fullRestored = fitAbortAndRestoreQueueResponse("restore-media", restored, Number.MAX_SAFE_INTEGER);
		const restoredBytes = Buffer.byteLength(JSON.stringify(fullRestored));
		expect(fitAbortAndRestoreQueueResponse("restore-media", restored, restoredBytes)).toEqual(fullRestored);
		expect(fitAbortAndRestoreQueueResponse("restore-media", restored, restoredBytes - 1)).toEqual({
			id: "restore-media",
			type: "response",
			command: "abort_and_restore_queue",
			success: true,
			data: {
				steering: [{ text: "steer clip" }],
				followUp: [{ text: "follow video" }],
				imagesDropped: true,
			},
		});
	});
});
