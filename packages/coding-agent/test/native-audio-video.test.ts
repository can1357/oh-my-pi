import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AudioContent, Context, Model, VideoDataContent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { resolveBlobRefsInEntriesSync } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { prepareEntryForPersistence } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import {
	AudioError,
	AudioSizeLimitError,
	type AudioInputTarget,
	adtsDurationSeconds,
	audioInputTargetForModel,
	normalizeProviderContextMediaForModel,
	parseAudioSelector,
	prepareAudioContent,
	probeAudio,
	formatAudioDetails,
	splitAudioReadTarget,
} from "@oh-my-pi/pi-coding-agent/utils/audio";
import {
	mediaCeilingBytesForModel,
	MediaSizeLimitError,
	probeVideo,
	sliceVideoBuffer,
} from "@oh-my-pi/pi-coding-agent/utils/video";
import { persistSessionMediaFile } from "@oh-my-pi/pi-coding-agent/utils/media-file";
import * as videoModule from "@oh-my-pi/pi-coding-agent/utils/video";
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

function astraModel(): Model<"openai-responses"> {
	return buildModel({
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
	});
}

/** Probe the duration of a prepared audio block by writing it next to the fixtures. */
async function audioDurationOf(dir: string, audio: AudioContent): Promise<number | undefined> {
	const file = path.join(dir, `probe-${Bun.hash(audio.data).toString(36)}.${audio.mimeType.split("/")[1]}`);
	await Bun.write(file, Buffer.from(audio.data, "base64"));
	return (await probeAudio(file)).durationSec;
}

describe("audio read selectors and request-time media normalization", () => {
	it("tells the model it can read media natively only for the modalities its transport sends", () => {
		const describeFor = (model: Model) => new ReadTool(readSession(os.tmpdir(), model)).description;
		const textOnly = buildModel({
			id: "text-only",
			name: "text-only",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: false,
			input: ["text", "image", "audio", "video"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8_192,
		});
		expect(describeFor(geminiModel())).toContain("Audio and video files: sent to you natively");
		expect(describeFor(astraModel())).toContain("Audio files: sent to you natively");
		// Declared audio/video on a transport that flattens them must not be advertised.
		expect(describeFor(textOnly)).not.toContain("sent to you natively");
	});

	it("reports the exact audio length so clip ranges can reach the tail", () => {
		const meta = {
			durationSec: 5.5,
			audioCodec: "flac",
			sampleRate: 44_100,
			channels: 1,
			bitrate: undefined,
			formatName: "flac",
		};
		expect(formatAudioDetails("pattern.flac", meta, 1024, "audio/flac")).toContain("5s (5.5s)");
	});

	it("parses :start-end audio selectors and splits them only off audio paths", () => {
		expect(parseAudioSelector("0:01-0:02.5")).toEqual({ startSec: 1, endSec: 2.5, raw: "0:01-0:02.5" });
		expect(parseAudioSelector("grid")).toBeNull();
		expect(parseAudioSelector("5-2")).toBeNull();
		expect(splitAudioReadTarget("/tmp/tone.ogg:0.5-1.5")).toEqual({ path: "/tmp/tone.ogg", sel: "0.5-1.5" });
		expect(splitAudioReadTarget("/tmp/notes.txt:1-2")).toBeNull();
		expect(splitAudioReadTarget("/tmp/tone.flac:12")).toBeNull();
	});

	it("returns the context untouched when the model takes its audio as is or sends none", async () => {
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "audio", data: "T2dnUw==", mimeType: "audio/ogg", durationSeconds: 3 },
						{ type: "audio", data: "SUQz", mimeType: "audio/mpeg", durationSeconds: 3 },
					],
					timestamp: 1,
				},
			],
		};
		expect(await normalizeProviderContextMediaForModel(context, geminiModel())).toBe(context);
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
	});

	it("sums raw AAC frame lengths across read chunks", async () => {
		// 48 kHz frames of 1024 samples, behind an ID3 tag, so frame headers straddle the 1 MiB reads.
		const frameLength = 299;
		const frames = 10_000;
		const tag = new Uint8Array(10 + 20);
		tag.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 20]);
		const stream = new Uint8Array(frames * frameLength);
		const header = [0xff, 0xf1, 0x4c, 0x80, frameLength >> 3, ((frameLength & 7) << 5) | 0x1f, 0xfc];
		for (let index = 0; index < frames; index++) stream.set(header, index * frameLength);
		expect(await adtsDurationSeconds(new Blob([tag, stream]))).toBeCloseTo((frames * 1024) / 48_000, 3);
		expect(await adtsDurationSeconds(new Blob([tag]))).toBeUndefined();
	});

	it("derives each API family's audio contract from the model", () => {
		const responses = audioInputTargetForModel(astraModel());
		expect(responses.accepts("audio/flac")).toBe(false);
		expect(responses.accepts("audio/mp4")).toBe(true);
		expect(responses.maxDurationSec).toBe(20 * 60);
		expect(responses.maxEncodedBytes).toBe(50 * 1024 * 1024);

		const gemini = audioInputTargetForModel(geminiModel());
		expect(gemini.accepts("audio/flac")).toBe(true);
		expect(gemini.maxDurationSec).toBeUndefined();

		const openrouter = audioInputTargetForModel(openrouterGeminiModel());
		expect(openrouter.accepts("audio/flac")).toBe(false);
		expect(openrouter.accepts("audio/wav")).toBe(true);
		expect(openrouter.maxDurationSec).toBeUndefined();
	});
});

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
	let flacPath: string;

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
		flacPath = path.join(testDir, "tone.flac");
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
		await runTestFfmpeg(["-f", "lavfi", "-i", "sine=frequency=587:duration=3", "-c:a", "flac", flacPath]);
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

	it("slices a one-second clip out of an mp3 read", async () => {
		const read = new ReadTool(readSession(testDir, geminiModel()));
		const result = await read.execute("read-a-clip", { path: `${mp3Path}:0.5-1.5` });
		const clip = result.content.find((c): c is AudioContent => c.type === "audio");
		expect(clip?.mimeType).toBe("audio/mpeg");
		expect(clip?.durationSeconds).toBeCloseTo(1, 1);
		expect(await audioDurationOf(testDir, clip!)).toBeCloseTo(1, 0);
	});

	it("transcodes a FLAC slice for OpenAI Responses and names the target in the note", async () => {
		const read = new ReadTool(readSession(testDir, astraModel()));
		const result = await read.execute("read-flac-clip", { path: `${flacPath}:0-1` });
		const clip = result.content.find((c): c is AudioContent => c.type === "audio");
		expect(clip?.mimeType).toBe("audio/mp4");
		expect(await audioDurationOf(testDir, clip!)).toBeCloseTo(1, 0);
		const text = result.content.find(c => c.type === "text")?.text;
		expect(text).toContain("(transcoded to audio/mp4 for OpenAI Responses audio input)");
	});

	it("keeps a bare FLAC read as FLAC for Gemini, which takes it natively", async () => {
		const read = new ReadTool(readSession(testDir, geminiModel()));
		const result = await read.execute("read-flac", { path: flacPath });
		const audio = result.content.find((c): c is AudioContent => c.type === "audio");
		expect(audio).toMatchObject({ mimeType: "audio/flac", data: (await Bun.file(flacPath).bytes()).toBase64() });
		expect(result.content.find(c => c.type === "text")?.text).not.toContain("transcoded");
	});

	it("reads clock, unit and second ranges of media kept under local://", async () => {
		const session = readSession(testDir, geminiModel());
		const read = new ReadTool(session);
		const media = { getArtifactsDir: () => path.join(testDir, "artifacts"), getSessionId: () => "kept" };
		const clipOf = async (url: string) => {
			const { content } = await read.execute("read-kept", { path: url });
			const block = content.find(part => part.type === "audio" || part.type === "video_data");
			return block && "durationSeconds" in block ? { type: block.type, seconds: block.durationSeconds } : undefined;
		};
		const video = await persistSessionMediaFile(mp4Path, "video", media);
		const audio = await persistSessionMediaFile(flacPath, "audio", media);
		for (const range of ["1-2", "0:01-0:02", "1s-2s"]) {
			expect(await clipOf(`${video!.url}:${range}`)).toEqual({ type: "video_data", seconds: 1 });
			expect(await clipOf(`${audio!.url}:${range}`)).toEqual({ type: "audio", seconds: 1 });
		}
	});

	it("gives a FLAC clip its own length instead of the whole recording's", async () => {
		const read = new ReadTool(readSession(testDir, geminiModel()));
		const result = await read.execute("read-native-flac-clip", { path: `${flacPath}:0-1` });
		const clip = result.content.find((c): c is AudioContent => c.type === "audio");
		expect(clip?.mimeType).toBe("audio/flac");
		expect(await audioDurationOf(testDir, clip!)).toBeCloseTo(1, 1);
	});

	it("takes a raw AAC file's length from its frames, which ffprobe only estimates", async () => {
		// A dense half, then a sparse one: ffprobe divides the size by the first frames' bitrate and reports too little.
		const halves = await Promise.all(
			["192k", "24k"].map(async bitrate => {
				const half = path.join(testDir, `half-${bitrate}.aac`);
				const source = ["-f", "lavfi", "-i", "anoisesrc=d=5:a=0.9:r=44100"];
				await runTestFfmpeg([...source, "-c:a", "aac", "-b:a", bitrate, half]);
				return Bun.file(half).bytes();
			}),
		);
		const aacPath = path.join(testDir, "varying.aac");
		await Bun.write(aacPath, Buffer.concat(halves));
		expect((await probeAudio(aacPath)).durationSec).toBeCloseTo(10, 0);
		const read = new ReadTool(readSession(testDir, geminiModel()));
		const result = await read.execute("read-aac-tail", { path: `${aacPath}:9-10` });
		expect(result.content.some(block => block.type === "audio")).toBe(true);
	});

	it("takes 50 MiB recordings on every OpenAI Responses host, and M4A and WebM as they are on Google AI Ultra", () => {
		const responses = (["openai-responses", "openai-codex-responses", "azure-openai-responses"] as const).map(
			api => audioInputTargetForModel({ ...astraModel(), api, provider: "proxy" } as Model).maxEncodedBytes,
		);
		expect(responses).toEqual([50 * 1024 * 1024, 50 * 1024 * 1024, 50 * 1024 * 1024]);
		const ultraModel = getBundledModel("google-ai-ultra", "gemini-4-neon")!;
		const ultra = audioInputTargetForModel(ultraModel);
		expect(ultra.maxEncodedBytes).toBe(94_371_840);
		expect(mediaCeilingBytesForModel(ultraModel)).toBe(70_778_880);
		const studio = audioInputTargetForModel(geminiModel());
		expect(["audio/mp4", "audio/webm"].map(mime => [ultra.accepts(mime), studio.accepts(mime)])).toEqual([
			[true, false],
			[true, false],
		]);
	});

	it("applies the 20-minute cap to OpenAI Responses only", async () => {
		const longMeta = { ...(await probeAudio(flacPath)), durationSec: 21 * 60 };
		await expect(
			prepareAudioContent(flacPath, { meta: longMeta, target: audioInputTargetForModel(astraModel()) }),
		).rejects.toThrow(/exceeding the 20m 0s limit of OpenAI Responses audio input/);
		const gemini = await prepareAudioContent(flacPath, {
			meta: longMeta,
			target: audioInputTargetForModel(geminiModel()),
		});
		expect(gemini.audio.mimeType).toBe("audio/flac");
	});

	it("converts request-time audio once, newest first, and never what the request has no room for", async () => {
		const model = buildModel({
			id: "wav-only-budget",
			name: "wav-only-budget",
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
		const ogg = await Bun.file(oggPath).bytes();
		const clip = (name: string): AudioContent => ({
			type: "audio",
			data: Buffer.concat([ogg, Buffer.from(name)]).toBase64(),
			mimeType: "audio/ogg",
		});
		const kindsOf = async (clips: readonly AudioContent[]) => {
			const context: Context = {
				messages: clips.map((block, index) => ({ role: "user", content: [block], timestamp: index })),
			};
			const { messages } = await normalizeProviderContextMediaForModel(context, model);
			return messages.map(message => {
				const block = Array.isArray(message.content) ? message.content[0] : undefined;
				return block?.type === "audio" ? block.mimeType : block?.type;
			});
		};
		const ffmpeg = spyOn(videoModule, "runFfmpeg").mockImplementation(async args => {
			await Bun.write(args.at(-1)!, new Uint8Array(6 * 1024 * 1024));
		});
		try {
			// Each clip takes 8 MiB of the 20 MiB budget: two fit, the third is found not to, the oldest is never tried.
			const large = ["a", "b", "c", "d"].map(clip);
			expect(await kindsOf(large)).toEqual(["text", "text", "audio/wav", "audio/wav"]);
			expect(ffmpeg).toHaveBeenCalledTimes(3);
			expect(await kindsOf(large)).toEqual(["text", "text", "audio/wav", "audio/wav"]);
			expect(ffmpeg).toHaveBeenCalledTimes(3);

			// A clip that cannot be converted goes out as it is, without another ffmpeg run per request.
			ffmpeg.mockClear();
			ffmpeg.mockRejectedValue(new videoModule.VideoError("Invalid data found when processing input"));
			const broken = [clip("broken")];
			expect(await kindsOf(broken)).toEqual(["audio/ogg"]);
			const attempts = ffmpeg.mock.calls.length;
			expect(await kindsOf(broken)).toEqual(["audio/ogg"]);
			expect(ffmpeg).toHaveBeenCalledTimes(attempts);
		} finally {
			ffmpeg.mockRestore();
		}
	});

	it("transcodes request-time audio to the formats an openaiAudioFormats allowlist names", async () => {
		const oggBytes = Buffer.from(await Bun.file(oggPath).bytes());
		const mp3Bytes = Buffer.from(await Bun.file(mp3Path).bytes());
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
		const contentOf = (normalized: Context): AudioContent[] => {
			const msg = normalized.messages[0];
			if (msg?.role !== "user" || !Array.isArray(msg.content)) throw new Error("expected user content");
			return msg.content as AudioContent[];
		};

		const [transcodedOgg, keptMp3] = contentOf(
			await normalizeProviderContextMediaForModel(context, openrouterGeminiModel()),
		);
		expect(transcodedOgg).toMatchObject({ type: "audio", mimeType: "audio/mpeg", durationSeconds: 3 });
		expect(await audioDurationOf(testDir, transcodedOgg!)).toBeCloseTo(3, 0);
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
		const [wavOgg] = contentOf(await normalizeProviderContextMediaForModel(context, wavOnlyModel));
		expect(wavOgg).toMatchObject({ type: "audio", mimeType: "audio/wav", durationSeconds: 3 });
		expect(await audioDurationOf(testDir, wavOgg!)).toBeCloseTo(3, 0);
	});

	it("returns native video_data with a contact-sheet preview and the kept source for whole videos and clips", async () => {
		const nativeRead = new ReadTool(readSession(testDir, geminiModel()));

		const wholeVideo = await nativeRead.execute("read-v", { path: mp4Path });
		const videoBlock = wholeVideo.content.find((c): c is VideoDataContent => c.type === "video_data");
		expect(videoBlock).toMatchObject({ mimeType: "video/mp4", hasAudio: true, sourcePath: mp4Path });
		expect(videoBlock?.durationSeconds).toBeGreaterThan(3);
		expect(videoBlock?.fps).toBeUndefined();
		expect(videoBlock?.preview?.mimeType).toBe("image/png");

		const clippedVideo = await nativeRead.execute("read-v-clip", { path: `${mp4Path}:1-3` });
		const clipBlock = clippedVideo.content.find((c): c is VideoDataContent => c.type === "video_data");
		expect(clipBlock?.startOffsetSec).toBeUndefined();
		expect(clipBlock?.endOffsetSec).toBeUndefined();
		expect(clipBlock?.durationSeconds).toBeCloseTo(2, 1);
		expect(clipBlock?.fps).toBeUndefined();
		expect(clipBlock?.sourcePath).toBe(mp4Path);
		expect(clipBlock?.preview?.mimeType).toBe("image/png");

		const gridVideo = await nativeRead.execute("read-v-grid", { path: `${mp4Path}:grid` });
		expect(gridVideo.content.some(c => c.type === "video_data" || c.type === "video")).toBe(false);
		expect(gridVideo.content.some(c => c.type === "image" && c.mimeType === "image/png")).toBe(true);
	});

	it("prepares audio-only containers for Gemini's accepted formats", async () => {
		const nativeRead = new ReadTool(readSession(testDir, geminiModel()));

		const webmAudio = await nativeRead.execute("read-webm-audio", { path: audioWebmPath });
		expect(webmAudio.content.some(c => c.type === "video_data" || c.type === "video")).toBe(false);
		const webmBlock = webmAudio.content.find((c): c is AudioContent => c.type === "audio");
		expect(webmBlock?.mimeType).toBe("audio/aac");
		expect(await audioDurationOf(testDir, webmBlock!)).toBeCloseTo(2, 0);

		const wholeAudio = await nativeRead.execute("read-a", { path: mp3Path });
		expect(wholeAudio.content.some(c => c.type === "audio" && c.mimeType === "audio/mpeg")).toBe(true);

		const mp4Audio = await nativeRead.execute("read-mp4-audio", { path: audioMp4Path });
		expect(mp4Audio.content.some(c => c.type === "video_data" || c.type === "video")).toBe(false);
		const mp4AudioBlock = mp4Audio.content.find((c): c is AudioContent => c.type === "audio");
		expect(mp4AudioBlock?.mimeType).toBe("audio/aac");
		expect(await audioDurationOf(testDir, mp4AudioBlock!)).toBeCloseTo(2, 0);
	});

	it("falls back to previews and metadata for models without native video or audio", async () => {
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
	});

	it("says why a video came back as a preview grid, and how to read a clip of it", async () => {
		const ceiling = spyOn(videoModule, "mediaCeilingBytesForModel").mockReturnValue(1024);
		try {
			const read = new ReadTool(readSession(testDir, geminiModel()));
			const result = await read.execute("read-oversized", { path: mp4Path });
			expect(result.content.map(block => block.type)).toEqual(["text", "image"]);
			const text = result.content.find(block => block.type === "text")?.text;
			expect(text).toContain("returning a preview grid instead");
			expect(text).toContain(":<start>-<end>");
		} finally {
			ceiling.mockRestore();
		}
	});

	it("reports an aborted transcode as an audio error, the only kind its callers handle", async () => {
		const meta = await probeAudio(flacPath);
		const prepared = prepareAudioContent(flacPath, { meta, signal: AbortSignal.abort() });
		await expect(prepared).rejects.toBeInstanceOf(AudioError);
	});

	it("converts a recording kept as M4A for the Gemini API, and leaves it alone for Google AI Ultra", async () => {
		const m4aPath = path.join(testDir, "kept.m4a");
		await runTestFfmpeg(["-i", flacPath, "-c:a", "aac", m4aPath]);
		const data = (await Bun.file(m4aPath).bytes()).toBase64();
		const context: Context = {
			messages: [{ role: "user", content: [{ type: "audio", data, mimeType: "audio/mp4" }], timestamp: 0 }],
		};
		const sent = await normalizeProviderContextMediaForModel(context, geminiModel());
		const [audio] = sent.messages[0]!.content as AudioContent[];
		expect(audio?.mimeType).toBe("audio/aac");
		expect(
			await normalizeProviderContextMediaForModel(context, getBundledModel("google-ai-ultra", "gemini-4-neon")!),
		).toBe(context);
	});

	it("converts recordings a Gemini session holds when the session moves to OpenAI", async () => {
		const recordings = await Promise.all(
			(["flac", "aac", "aiff"] as const).map(async format => {
				const file = path.join(testDir, `moved.${format}`);
				await runTestFfmpeg(["-i", flacPath, file]);
				const data = (await Bun.file(file).bytes()).toBase64();
				return { type: "audio" as const, data, mimeType: `audio/${format}` };
			}),
		);
		const wav = { type: "audio" as const, data: (await Bun.file(wavPath).bytes()).toBase64(), mimeType: "audio/wav" };
		const context: Context = { messages: [{ role: "user", content: [...recordings, wav], timestamp: 0 }] };
		for (const provider of ["openai-codex", "openai"] as const) {
			const sent = await normalizeProviderContextMediaForModel(context, getBundledModel(provider, "gpt-6.3-astra")!);
			const content = sent.messages[0]!.content as AudioContent[];
			expect(content.map(block => block.mimeType)).toEqual(["audio/mp4", "audio/mp4", "audio/mp4", "audio/wav"]);
			expect(content[3]).toBe(wav);
		}
	});

	it("refuses clips that do not fit the budget even after re-encoding", async () => {
		const tiny: AudioInputTarget = { ...audioInputTargetForModel(geminiModel()), maxEncodedBytes: 64 };
		await expect(
			prepareAudioContent(mp3Path, { target: tiny, range: { startSec: 0, endSec: 1 } }),
		).rejects.toBeInstanceOf(AudioSizeLimitError);
		await expect(sliceVideoBuffer(mp4Path, 0, 1, 64)).rejects.toBeInstanceOf(MediaSizeLimitError);
	});

	it("names a clip range that fits when a slice is over budget", async () => {
		// Noise defeats compression, so size grows ~linearly with length and a cap can split the range.
		const noisyPath = path.join(testDir, "noisy.mp4");
		await runTestFfmpeg([
			"-f",
			"lavfi",
			"-i",
			"testsrc=duration=20:size=320x240:rate=25,noise=alls=100:allf=t",
			"-pix_fmt",
			"yuv420p",
			"-c:v",
			"libx264",
			noisyPath,
		]);
		// The CRF 28 re-encode of the source's 18s lands near 3/10 of its size; 1/8 fits roughly 40%.
		const cap = Math.floor((await Bun.file(noisyPath).size) / 8);
		const error = await sliceVideoBuffer(noisyPath, 2, 20, cap).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(MediaSizeLimitError);
		const hint = /e\.g\. :(\d+):(\d+)-(\d+):(\d+)\./.exec((error as Error).message);
		expect(hint).not.toBeNull();
		const [startSec, endSec] = [Number(hint![1]) * 60 + Number(hint![2]), Number(hint![3]) * 60 + Number(hint![4])];
		expect(startSec).toBe(2);
		expect(endSec).toBeLessThan(20);
		const fitted = await sliceVideoBuffer(noisyPath, startSec, endSec, cap);
		expect(fitted.buffer.length).toBeLessThanOrEqual(cap);
	});

	it("remuxes non-mp4 containers to MP4 for native video reads", async () => {
		const nativeRead = new ReadTool(readSession(testDir, geminiModel()));
		const mkvRead = await nativeRead.execute("read-mkv", { path: mkvPath });
		const mkvVideo = mkvRead.content.find((c): c is VideoDataContent => c.type === "video_data");
		expect(mkvVideo?.mimeType).toBe("video/mp4");
		expect(mkvRead.content.find(c => c.type === "text")?.text).not.toContain("re-encoded");
	});

	it("compresses accepted lossless audio over the budget, and refuses it when even that does not fit", async () => {
		expect(Bun.file(wavPath).size).toBeGreaterThan(100_000);
		const target: AudioInputTarget = {
			...audioInputTargetForModel(openrouterGeminiModel()),
			maxEncodedBytes: 64 * 1024,
		};
		const rescued = await prepareAudioContent(wavPath, { target });
		expect(rescued.transcoded).toBe(true);
		expect(rescued.audio.mimeType).toBe("audio/mpeg");
		expect(rescued.audio.data.length).toBeLessThanOrEqual(64 * 1024);
		expect(await audioDurationOf(testDir, rescued.audio)).toBeCloseTo(2, 0);

		await expect(
			prepareAudioContent(wavPath, { target: { ...target, maxEncodedBytes: 2048 } }),
		).rejects.toBeInstanceOf(AudioSizeLimitError);
	});

	it("reads cover-art MP4s as audio without the attached picture", async () => {
		const coverMeta = await probeVideo(coverArtMp4Path);
		expect(coverMeta.videoCodec).toBeUndefined();
		expect(coverMeta.hasAudio).toBe(true);
		expect(coverMeta.audioSampleRate).toBe(44100);
		expect(coverMeta.audioChannels).toBe(1);

		const coverRead = await new ReadTool(readSession(testDir, astraModel())).execute("read-cover-mp4", {
			path: coverArtMp4Path,
		});
		expect(coverRead.content.some(c => c.type === "video_data" || c.type === "video" || c.type === "image")).toBe(
			false,
		);
		const coverAudio = coverRead.content.find((c): c is AudioContent => c.type === "audio");
		expect(coverAudio?.mimeType).toBe("audio/mp4");
		const copiedPath = path.join(testDir, "cover-copy.m4a");
		await Bun.write(copiedPath, Buffer.from(coverAudio!.data, "base64"));
		const probe = Bun.spawnSync([
			"ffprobe",
			"-v",
			"error",
			"-show_entries",
			"stream=codec_type",
			"-of",
			"csv=p=0",
			copiedPath,
		]);
		expect(probe.stdout.toString().trim().split("\n")).toEqual(["audio"]);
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
