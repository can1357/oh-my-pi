import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { normalizeProviderContextMediaForModel } from "@oh-my-pi/pi-coding-agent/session/provider-media-budget";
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
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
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
	AudioError,
	AudioSizeLimitError,
	type AudioInputTarget,
	adtsDurationSeconds,
	audioInputTargetForModel,
	parseAudioSelector,
	prepareAudioContent,
	probeAudio,
	formatAudioDetails,
	splitAudioReadTarget,
} from "@oh-my-pi/pi-coding-agent/utils/audio";
import {
	MediaSizeLimitError,
	mediaCeilingBytesForModel,
	probeVideo,
	sliceVideoBuffer,
} from "@oh-my-pi/pi-coding-agent/utils/video";
import { persistSessionMediaFile } from "@oh-my-pi/pi-coding-agent/utils/media-file";
import { isGeminiFilesUploadEnabled } from "@oh-my-pi/pi-coding-agent/blob-broker/settings";
import * as audioModule from "@oh-my-pi/pi-coding-agent/utils/audio";
import { encodePcm16Wav } from "@oh-my-pi/pi-coding-agent/stt/wav";
import type { PromptClips, PromptMedia } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { fitPromptClips } from "@oh-my-pi/pi-coding-agent/session/prompt-clips";
import * as videoModule from "@oh-my-pi/pi-coding-agent/utils/video";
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
			hasAudio: true,
		});
		// A later turn converts the prompt anew (here from an edited copy); the video must not be converted again.
		const [companion, prompt] = history;
		const edited = { ...prompt, timestamp: 3 } as AgentMessage;
		const again = await normalizeProviderContextMediaForModel(
			{ messages: convertToLlm([companion!, edited], gemini) },
			gemini,
		);
		const againUser = again.messages.find(m => m.role === "user");
		expect(againUser?.content[1]).toBe(gemUser!.content[1]!);

		// The block is built after secrets are redacted and blocked images dropped: neither may come back with it.
		const sent = JSON.stringify(gemUser);
		expect(sent).not.toContain(mp4Path);
		expect(sent).not.toContain(preview.data);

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

	it("reuses materialized video blocks across requests and does not retry a video that cannot be materialized", async () => {
		const gemini = geminiModel();
		const contextFor = (ref: VideoReferenceContent): Context => ({
			messages: [{ role: "user", content: [{ type: "text", text: "watch" }, ref], timestamp: 1 }],
		});
		const blocksOf = (ctx: Context) => {
			const user = ctx.messages[0];
			if (user?.role !== "user" || !Array.isArray(user.content)) throw new Error("expected user content");
			return user.content;
		};
		const mkvRef: VideoReferenceContent = {
			type: "video",
			videoId: "vid_mkv",
			sourcePath: mkvPath,
			mimeType: "video/x-matroska",
		};
		const first = blocksOf(await normalizeProviderContextMediaForModel(contextFor(mkvRef), gemini));
		const second = blocksOf(await normalizeProviderContextMediaForModel(contextFor(mkvRef), gemini));
		expect(first[1]).toMatchObject({ type: "video_data", mimeType: "video/mp4" });
		expect(second[1]).toBe(first[1]);

		const brokenPath = path.join(testDir, "broken.mkv");
		await Bun.write(brokenPath, "not a video");
		const brokenRef: VideoReferenceContent = { ...mkvRef, videoId: "vid_broken", sourcePath: brokenPath };
		const remuxSpy = spyOn(videoModule, "remuxVideoToMp4Buffer");
		try {
			const brokenCtx = contextFor(brokenRef);
			expect(await normalizeProviderContextMediaForModel(brokenCtx, gemini)).toBe(brokenCtx);
			expect(await normalizeProviderContextMediaForModel(brokenCtx, gemini)).toBe(brokenCtx);
			expect(remuxSpy).toHaveBeenCalledTimes(1);
		} finally {
			remuxSpy.mockRestore();
		}
	});

	it("loads the newest videos a request has room for and converts none of them again", async () => {
		const gemini = geminiModel();
		const reference = async (name: string): Promise<VideoReferenceContent> => {
			const file = path.join(testDir, `${name}.mkv`);
			await fs.copyFile(mkvPath, file);
			return {
				type: "video",
				videoId: `vid_${name}`,
				sourcePath: file,
				mimeType: "video/x-matroska",
				metadata: { durationSeconds: 4, width: 160, height: 120, hasAudio: true },
			};
		};
		const typesOf = async (references: readonly VideoReferenceContent[]) => {
			const messages = references.map((block, index) => ({
				role: "user" as const,
				content: [block],
				timestamp: index,
			}));
			const normalized = await normalizeProviderContextMediaForModel({ messages }, gemini);
			return normalized.messages.map(message =>
				Array.isArray(message.content) ? message.content[0]?.type : undefined,
			);
		};
		let bytes = 16;
		const remux = spyOn(videoModule, "remuxVideoToMp4Buffer").mockImplementation(async () => ({
			buffer: Buffer.alloc(bytes),
			mimeType: "video/mp4",
			reencoded: false,
		}));
		try {
			const short = await Promise.all(Array.from({ length: 12 }, (_, index) => reference(`short-${index}`)));
			expect(await typesOf(short)).toEqual(Array(12).fill("video_data"));
			expect(await typesOf(short)).toEqual(Array(12).fill("video_data"));
			expect(remux).toHaveBeenCalledTimes(12);

			// 8 MiB of base64 each, 20 MiB for the request: the oldest is never converted, the next once.
			bytes = 6 * 1024 * 1024;
			remux.mockClear();
			const large = await Promise.all(["a", "b", "c", "d"].map(name => reference(`large-${name}`)));
			expect(await typesOf(large)).toEqual(["text", "text", "video_data", "video_data"]);
			expect(await typesOf(large)).toEqual(["text", "text", "video_data", "video_data"]);
			expect(remux).toHaveBeenCalledTimes(3);
		} finally {
			remux.mockRestore();
		}
	});

	it("sends the new bytes of a video replaced in place at the same size and time", async () => {
		const file = path.join(testDir, "replaced.mp4");
		const time = new Date(1_700_000_000_000);
		const sentData = async () => {
			const reference: VideoReferenceContent = {
				type: "video",
				videoId: "vid_replaced",
				sourcePath: file,
				mimeType: "video/mp4",
				metadata: { durationSeconds: 1 },
			};
			const { messages } = await normalizeProviderContextMediaForModel(
				{ messages: [{ role: "user", content: [reference], timestamp: 1 }] },
				geminiModel(),
			);
			const block = Array.isArray(messages[0]!.content) ? messages[0]!.content[0] : undefined;
			return block?.type === "video_data" ? Buffer.from(block.data, "base64").toString() : undefined;
		};
		await Bun.write(file, "first");
		await fs.utimes(file, time, time);
		expect(await sentData()).toBe("first");
		await Bun.write(file, "other");
		await fs.utimes(file, time, time);
		expect(await sentData()).toBe("other");
	});

	it("tells the model when a materialized video had to be re-encoded", async () => {
		const reencodedPath = path.join(testDir, "reencoded.mkv");
		await fs.copyFile(mkvPath, reencodedPath);
		const remuxSpy = spyOn(videoModule, "remuxVideoToMp4Buffer").mockResolvedValue({
			buffer: Buffer.from(await Bun.file(mp4Path).bytes()),
			mimeType: "video/mp4",
			reencoded: true,
		});
		try {
			const ref: VideoReferenceContent = {
				type: "video",
				videoId: "vid_reencoded",
				sourcePath: reencodedPath,
				mimeType: "video/x-matroska",
			};
			const normalized = await normalizeProviderContextMediaForModel(
				{ messages: [{ role: "user", content: [ref], timestamp: 1 }] },
				geminiModel(),
			);
			const user = normalized.messages[0];
			if (user?.role !== "user" || !Array.isArray(user.content)) throw new Error("expected user content");
			expect(user.content.map(block => block.type)).toEqual(["text", "video_data"]);
			expect(user.content[0]).toMatchObject({ text: expect.stringContaining("this video was re-encoded") });
			// The note is added after secrets are redacted from the messages.
			expect(JSON.stringify(user)).not.toContain(testDir);
		} finally {
			remuxSpy.mockRestore();
		}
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
		expect(offAudioBlock?.mimeType).toBe("audio/aac");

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

			const { context: decorated } = await manager.decorateContext(sourceContext, model, {
				onlyBlocks: new Set([bigVideo]),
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

			// Calling decorateContext without onlyBlocks also uploads fresh video_data even though model.input lists "video".
			const freshVideo: VideoDataContent = {
				type: "video_data",
				data: Buffer.alloc(200, 9).toBase64(),
				mimeType: "video/mp4",
			};
			const unfilteredContext: Context = {
				messages: [{ role: "user", content: [freshVideo], timestamp: 2 }],
			};
			const { context: decoratedUnfiltered } = await manager.decorateContext(unfilteredContext, model);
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

			const { context: second } = await manager.decorateContext(context, model);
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

	it("keeps polling an uploaded file through passing errors, and gives up on a refusal", async () => {
		const upload = (polls: ((init?: RequestInit) => Response | Promise<Response>)[]) => {
			const calls: string[] = [];
			const client = createGeminiProviderFileClient(
				geminiModel(),
				"test-goog-key",
				async (input, init) => {
					const url = String(input);
					calls.push(init?.method ?? "GET");
					if (url.endsWith("/upload/v1beta/files")) {
						return new Response(null, {
							status: 200,
							headers: { "X-Goog-Upload-URL": "https://upload.example/s" },
						});
					}
					const file = {
						name: "files/v1",
						uri: "https://generativelanguage.googleapis.com/v1beta/files/v1",
						mimeType: "video/mp4",
						expirationTime: "2099-01-01T00:00:00Z",
					};
					if (url === "https://upload.example/s") return Response.json({ file: { ...file, state: "PROCESSING" } });
					return polls.length > 0 ? polls.shift()!(init) : Response.json({ ...file, state: "ACTIVE" });
				},
				{ pollInitialDelayMs: 0, pollMaxDelayMs: 0, pollRequestTimeoutMs: 20 },
			);
			return { calls, result: client!.upload({ bytes: new Uint8Array([1]), mimeType: "video/mp4" }) };
		};
		const passing = upload([
			() => new Response(null, { status: 503 }),
			() => new Response(null, { status: 429 }),
			() => {
				throw new TypeError("connection reset");
			},
			// Never answers: only the request's own timeout ends it.
			init => {
				const { promise, reject } = Promise.withResolvers<Response>();
				init?.signal?.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
				return promise;
			},
		]);
		expect(await passing.result).toMatchObject({ id: "files/v1" });
		expect(passing.calls).not.toContain("DELETE");
		const refused = upload([() => new Response(null, { status: 403 })]);
		await expect(refused.result).rejects.toThrow("403");
		expect(refused.calls).toContain("DELETE");
	});

	it("tells the user and the model about a failed upload, and does not repeat it with every request", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-failed-upload-"));
		let attempts = 0;
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => {
			attempts++;
			return new Response(null, { status: 503 });
		}) as unknown as typeof globalThis.fetch);
		const notices: string[] = [];
		const service = new LiveImageUrlService(
			// Both ways of uploading, which share what failed.
			Settings.isolated(
				{
					"media.geminiFilesAutoUpload": true,
					"images.urls.enabled": true,
					"images.urls.backends": ["provider-files"],
				},
				{ agentDir: tempDir },
			),
			() => tempDir,
			async () => "test-goog-key",
			message => notices.push(message),
		);
		try {
			const data = Buffer.alloc(16 * 1024 * 1024, 7).toBase64();
			// A second read of the same file is a new block with the same bytes.
			const request = (): Context => ({
				messages: [{ role: "user", content: [{ type: "video_data", data, mimeType: "video/mp4" }], timestamp: 1 }],
			});
			const sent = [
				await service.decorateContext(request(), geminiModel()),
				await service.decorateContext(request(), geminiModel()),
			];
			expect(attempts).toBe(1);
			expect(notices).toHaveLength(1);
			expect(notices[0]).toContain("503");
			for (const context of sent) {
				const [block] = context.messages[0]!.content as { text: string }[];
				expect(block?.text).toStartWith(
					"[video omitted: it is too large to send inline and uploading it to Gemini failed",
				);
			}
		} finally {
			service.dispose();
			fetchSpy.mockRestore();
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
		expect(mediaCeilingBytesForModel(officialGemini)).toBe(15 * 1024 * 1024);
		expect(mediaCeilingBytesForModel(officialGemini, { allowGeminiFilesUpload: true })).toBe(100 * 1024 * 1024);
		expect(mediaCeilingBytesForModel(customGemini, { allowGeminiFilesUpload: true })).toBe(15 * 1024 * 1024);

		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-live-media-"));
		const deleted: string[] = [];
		let uploadCount = 0;
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (init?.method === "DELETE") {
				deleted.push(url);
				return new Response(null, { status: 200 });
			}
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

			// With media.geminiFilesAutoUpload enabled, a >20 MiB encoded video auto-uploads, and is uploaded again when Gemini rejects the file.
			const decoratedBig = await optInService.decorateContext(bigContext, officialGemini);
			expect(uploadCount).toBe(1);
			const bigMsg1 = decoratedBig.messages[0];
			if (bigMsg1?.role !== "user" || !Array.isArray(bigMsg1.content)) throw new Error("expected decorated message");
			expect((bigMsg1.content[0] as VideoDataContent).providerFile?.uri).toBe(
				"https://generativelanguage.googleapis.com/v1beta/files/bigvid1",
			);
			const schemaError = "400 Invalid value at 'tools[0].function_declarations[0].parameters'";
			expect(await optInService.fallbackContext(decoratedBig, officialGemini, undefined, schemaError)).toBe(
				decoratedBig,
			);
			expect({ uploadCount, deleted }).toEqual({ uploadCount: 1, deleted: [] });
			const fileError = "403 You do not have permission to access the File bigvid1 or it may not exist.";
			const refreshed = await optInService.fallbackContext(decoratedBig, officialGemini, undefined, fileError);
			expect(uploadCount).toBe(2);
			expect(deleted).toEqual(["https://generativelanguage.googleapis.com/v1beta/files/bigvid1"]);
			expect((refreshed.messages[0]!.content as VideoDataContent[])[0]?.providerFile?.uri).toBe(
				"https://generativelanguage.googleapis.com/v1beta/files/bigvid2",
			);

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
			expect(uploadCount).toBe(3);
			const combinedMsg = decoratedCombined.messages[0];
			if (combinedMsg?.role !== "user" || !Array.isArray(combinedMsg.content))
				throw new Error("expected combined message");
			expect((combinedMsg.content[0] as VideoDataContent).providerFile).toBeUndefined();
			expect((combinedMsg.content[1] as VideoDataContent).providerFile?.uri).toBe(
				"https://generativelanguage.googleapis.com/v1beta/files/bigvid3",
			);

			// Both inline would exceed the budget, so the rejected one is uploaded again.
			const refreshedCombined = await optInService.fallbackContext(decoratedCombined, officialGemini);
			expect((refreshedCombined.messages[0]!.content as VideoDataContent[])[1]?.providerFile?.uri).toBe(
				"https://generativelanguage.googleapis.com/v1beta/files/bigvid4",
			);

			// A single 10 MiB clip fits the inline budget on fallback, restores inline, and invalidates its cached handle.
			const singleContext: Context = { messages: [{ role: "user", content: [mediumClip], timestamp: 3 }] };
			const uploadedSingle = await providerFilesService.decorateContext(singleContext, officialGemini);
			expect(uploadCount).toBe(5);
			const restoredSingle = await providerFilesService.fallbackContext(uploadedSingle, officialGemini);
			const restoredMsg = restoredSingle.messages[0];
			if (restoredMsg?.role !== "user" || !Array.isArray(restoredMsg.content))
				throw new Error("expected restored message");
			expect((restoredMsg.content[0] as VideoDataContent).providerFile).toBeUndefined();
			expect((restoredMsg.content[0] as VideoDataContent).data).toBe(mediumClip.data);

			const reuploadedSingle = await providerFilesService.decorateContext(restoredSingle, officialGemini);
			expect(uploadCount).toBe(6);
			const reuploadedMsg = reuploadedSingle.messages[0];
			if (reuploadedMsg?.role !== "user" || !Array.isArray(reuploadedMsg.content))
				throw new Error("expected reuploaded message");
			expect((reuploadedMsg.content[0] as VideoDataContent).providerFile?.uri).toBe(
				"https://generativelanguage.googleapis.com/v1beta/files/bigvid6",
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
			expect(uploadCount).toBe(7);
			const openAiMsg = openAiDecorated.messages[0];
			if (openAiMsg?.role !== "user" || !Array.isArray(openAiMsg.content)) throw new Error("expected openai msg");
			expect((openAiMsg.content[0] as { providerFile?: { id?: string } }).providerFile?.id).toBe("file-openai-7");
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
	setHostMcpManager = (): void => {};
	subscribeCommandMetadataChanged = (): (() => void) => () => {};
	readonly promptCalls: Array<{
		text: string;
		images?: ImageContent[];
		audios?: AudioContent[];
		videos?: VideoDataContent[];
		omitted?: readonly string[];
	}> = [];
	readonly joinCalls: Array<{
		text: string;
		images?: ImageContent[];
		queue?: "steering" | "followUp";
		audios?: AudioContent[];
		videos?: VideoDataContent[];
		omitted?: readonly string[];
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
	abort = async () => {};
	dispose = async () => {};
	prompt = async (text: string, options?: PromptMedia & PromptClips) => {
		this.promptCalls.push({
			text,
			images: options?.images,
			...(options?.audios ? { audios: options.audios } : {}),
			...(options?.videos ? { videos: options.videos } : {}),
			...(options?.omitted ? { omitted: options.omitted } : {}),
		});
		return false;
	};
	joinActiveTurn = async (
		text: string,
		images?: ImageContent[],
		options?: PromptClips & { queue?: "steering" | "followUp" },
	) => {
		this.joinCalls.push({
			text,
			images,
			queue: options?.queue,
			...(options?.audios ? { audios: options.audios } : {}),
			...(options?.videos ? { videos: options.videos } : {}),
			...(options?.omitted ? { omitted: options.omitted } : {}),
		});
		return true;
	};
}

/** Runs `use` with an ACP agent that has one open session. */
async function withAcpMediaAgent(
	use: (agent: AcpAgent, session: AcpMediaTestSession, sessionId: string) => Promise<void>,
): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-clips-"));
	const abortController = new AbortController();
	try {
		const sessions: AcpMediaTestSession[] = [];
		const connection = {
			sessionUpdate: async () => {},
			extNotification: async () => {},
			signal: abortController.signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const agent = new AcpAgent(
			connection,
			async cwd => {
				const session = new AcpMediaTestSession(cwd, path.join(root, "sessions"));
				sessions.push(session);
				return session as unknown as AgentSession;
			},
			new AcpMediaTestSession(root, path.join(root, "initial")) as unknown as AgentSession,
		);
		const { sessionId } = await agent.newSession({ cwd: root, mcpServers: [] });
		await use(agent, sessions[0]!, sessionId);
	} finally {
		abortController.abort();
		await removeWithRetries(root);
	}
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

	it.skipIf(!hasFfmpeg)("prepares ACP audio for OpenAI Responses and names audio it cannot prepare", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-audio-prep-"));
		const cwd = path.join(root, "cwd");
		const abortController = new AbortController();
		try {
			await fs.mkdir(cwd, { recursive: true });
			const flacPath = path.join(root, "voice.flac");
			await runTestFfmpeg(["-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "flac", flacPath]);
			const flacBase64 = (await Bun.file(flacPath).bytes()).toBase64();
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
					session.model = astraModel();
					sessions.push(session);
					return session as unknown as AgentSession;
				},
				new AcpMediaTestSession(cwd, path.join(root, "initial")) as unknown as AgentSession,
			);
			const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });
			await agent.prompt({
				sessionId,
				prompt: [
					{ type: "text", text: "listen" },
					{ type: "audio", data: flacBase64, mimeType: "audio/flac" },
					{ type: "resource", resource: { uri: "file:///noise.flac", blob: "Tk9JU0U=", mimeType: "audio/flac" } },
				],
			});
			const [call] = sessions[0]?.promptCalls ?? [];
			expect(call?.audios).toHaveLength(1);
			expect(call?.audios?.[0]?.mimeType).toBe("audio/mp4");
			expect(await audioDurationOf(root, call!.audios![0]!)).toBeCloseTo(1, 0);
			expect(call?.text).toBe("listen");
			expect(call?.omitted).toEqual([expect.stringMatching(/^\[audio omitted: /)]);
		} finally {
			abortController.abort();
			await removeWithRetries(root);
		}
	});

	it("names clips the ACP session's model cannot take instead of storing them", async () => {
		await withAcpMediaAgent(async (agent, session, sessionId) => {
			session.model = { ...geminiModel(), name: "Text Only", input: ["text"] };
			const clips = [
				{ type: "audio" as const, data: "V0FW", mimeType: "audio/wav" },
				{
					type: "resource" as const,
					resource: { uri: "file:///clip.mp4", blob: "TVA0", mimeType: "video/mp4" },
				},
			];
			await agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }, ...clips] });
			const omitted = [
				"[audio omitted: Text Only does not take audio input]",
				"[video omitted: Text Only does not take video input]",
			];
			expect(session.promptCalls).toEqual([{ text: "hi", images: [], omitted }]);
			await agent.extMethod("_session/steering", { sessionId, prompt: clips });
			expect(session.joinCalls).toEqual([{ text: "", images: [], queue: "steering", omitted }]);
		});
	});

	it("stops converting a clip when the ACP client cancels or closes the session", async () => {
		await withAcpMediaAgent(async (agent, session, sessionId) => {
			session.model = astraModel();
			let started = Promise.withResolvers<void>();
			const prepare = spyOn(audioModule, "prepareAudioBytes").mockImplementation((_bytes, _mime, options) => {
				started.resolve();
				const stopped = Promise.withResolvers<never>();
				options!.signal!.addEventListener("abort", () => stopped.reject(options!.signal!.reason), { once: true });
				return stopped.promise;
			});
			try {
				const prompt = [{ type: "audio" as const, data: "V0FW", mimeType: "audio/flac" }];
				const settle = (run: Promise<unknown>) =>
					run.then(
						value => ({ value }),
						(error: unknown) => ({ error }),
					);
				const steer = () => agent.extMethod("_session/steering", { sessionId, prompt });

				let pending = settle(agent.prompt({ sessionId, prompt }));
				await started.promise;
				await agent.cancel({ sessionId });
				expect(await pending).toMatchObject({ value: { stopReason: "cancelled" } });

				started = Promise.withResolvers<void>();
				pending = settle(steer());
				await started.promise;
				await agent.cancel({ sessionId });
				expect(await pending).toMatchObject({ value: { outcome: "promptRequired" } });

				started = Promise.withResolvers<void>();
				pending = settle(steer());
				await started.promise;
				await agent.closeSession({ sessionId });
				expect(await pending).toHaveProperty("error");
				expect(session.promptCalls).toEqual([]);
				expect(session.joinCalls).toEqual([]);
			} finally {
				prepare.mockRestore();
			}
		});
	});

	it("waits for model discovery, and completes clips named by reference that leave out optional fields", async () => {
		const session = {
			model: { ...geminiModel(), input: ["text"] } as Model,
			settings: Settings.isolated(),
			startupModelRebind: Bun.sleep(5).then(() => {
				session.model = geminiModel();
			}),
		};
		const providerFile = {
			provider: "google" as const,
			uri: "https://generativelanguage.googleapis.com/v1beta/files/x",
		};
		const fitted = await fitPromptClips(session, {
			audios: [{ url: "https://example.invalid/a.mp3", mimeType: "audio/mpeg" } as AudioContent],
			videos: [{ providerFile, mimeType: "video/mp4" } as VideoDataContent],
		});
		expect(fitted).toEqual({
			audios: [{ type: "audio", data: "", url: "https://example.invalid/a.mp3", mimeType: "audio/mpeg" }],
			videos: [{ type: "video_data", data: "", providerFile, mimeType: "video/mp4" }],
			omitted: [],
		});
	});

	it("keeps a client's recording as it came after probing its length for OpenAI, and still converts raw PCM", async () => {
		const session = { model: astraModel(), settings: Settings.isolated() };
		const samples = new Int16Array(16_000).map((_, index) => Math.round(8_000 * Math.sin(index / 8)));
		const pcm = Buffer.from(samples.buffer).toString("base64");
		const wav = Buffer.from(encodePcm16Wav([samples], 16_000)).toString("base64");
		const fitted = await fitPromptClips(session, {
			audios: [
				{ type: "audio", data: wav, mimeType: "audio/x-wav" },
				{ type: "audio", data: pcm, mimeType: "audio/pcm", format: { type: "audio/pcm", sampleRate: 16_000 } },
			],
		});
		const expected = { type: "audio", data: wav, mimeType: "audio/wav" };
		expect(fitted.audios).toEqual([expect.objectContaining(expected), expect.objectContaining(expected)]);
		if (hasFfmpeg) expect(fitted.audios[0]?.durationSeconds).toBeCloseTo(1, 1);
	});

	it("sends a client's accepted recording as it came, cleaning up base64 a provider would refuse", async () => {
		const session = { model: geminiModel(), settings: Settings.isolated() };
		const data = Buffer.alloc(90, 7).toString("base64");
		const wrapped = `${data.slice(0, 76)}\r\n${data.slice(76)}`;
		const fitted = await fitPromptClips(session, {
			audios: [data, wrapped].map(text => ({ type: "audio", data: text, mimeType: "audio/mp3" })),
		});
		expect(fitted).toEqual({
			audios: [data, data].map(text => ({ type: "audio", data: text, mimeType: "audio/mpeg" })),
			videos: [],
			omitted: [],
		});
	});

	it("leaves out a client's video over the model's limit and refuses containers no model takes", async () => {
		const model = geminiModel();
		const settings = Settings.isolated();
		const ceiling = mediaCeilingBytesForModel(model, {
			allowGeminiFilesUpload: isGeminiFilesUploadEnabled(settings),
		});
		const clip = (mimeType: string, data: string): VideoDataContent => ({ type: "video_data", mimeType, data });
		const small = clip("video/mp4; codecs=avc1", "TVA0");
		const ceilingSpy = spyOn(videoModule, "mediaCeilingBytesForModel").mockReturnValue(8);
		try {
			const big = clip("video/mp4", Buffer.alloc(9).toString("base64"));
			const fitted = await fitPromptClips(
				{ model, settings },
				{ videos: [big, small, clip("video/x-matroska", "TUtW")] },
			);
			expect(ceiling).toBeGreaterThan(8);
			expect(fitted.videos).toEqual([clip("video/mp4", "TVA0")]);
			expect(fitted.omitted).toHaveLength(2);
			expect(fitted.omitted[0]).toStartWith("[video omitted: ");
			expect(fitted.omitted[1]).toContain("video/x-matroska");
		} finally {
			ceilingSpy.mockRestore();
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
			data: { removed: true, audioVideoDropped: true },
		});
		const mixed = { ...removed, images: [{ type: "image" as const, mimeType: "image/png", data: "AAAA" }] };
		expect(fitRemoveQueuedMessageResponse("rm-mixed", mixed, removedBytes - 1)).toMatchObject({
			data: { removed: true, imagesDropped: true, audioVideoDropped: true },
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
				audioVideoDropped: true,
			},
		});
	});
});
