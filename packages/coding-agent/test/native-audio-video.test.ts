import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AudioContent, Context, Model, VideoDataContent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { resolveBlobRefsInEntriesSync } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { prepareEntryForPersistence } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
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
import { probeVideo, sliceVideoBuffer } from "@oh-my-pi/pi-coding-agent/utils/video";
import { $which, removeWithRetries } from "@oh-my-pi/pi-utils";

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
