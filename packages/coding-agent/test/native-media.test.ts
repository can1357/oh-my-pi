/**
 * Audio and video for models that take them inline: what `read` returns, and what a request loads from history.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type {
	AudioContent,
	Context,
	ImageContent,
	Model,
	UserContentBlock,
	VideoReferenceContent,
} from "@oh-my-pi/pi-ai";
import { inlineMediaBudget } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { convertMessages as convertGoogleMessages } from "@oh-my-pi/pi-ai/providers/google-shared";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { convertToLlm, replaceLlmImagesWithText } from "@oh-my-pi/pi-coding-agent/session/messages";
import { clampProviderContextAudio } from "@oh-my-pi/pi-coding-agent/session/provider-audio-budget";
import { loadProviderMedia } from "@oh-my-pi/pi-coding-agent/session/provider-media";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { generateFileMentionMessages } from "@oh-my-pi/pi-coding-agent/utils/file-mentions";
import { persistSessionMediaFile, resolveSessionMediaPath } from "@oh-my-pi/pi-coding-agent/utils/media-file";
import { findMediaBinary, probeVideo, runFfmpeg } from "@oh-my-pi/pi-coding-agent/utils/video";
import * as audioModule from "@oh-my-pi/pi-coding-agent/utils/audio";
import * as videoModule from "@oh-my-pi/pi-coding-agent/utils/video";
import { TempDir } from "@oh-my-pi/pi-utils";

const gemini: Model = getBundledModel("google", "gemini-3-flash-preview");
const textModel: Model = { ...gemini, input: ["text", "image"] };
const astra: Model = getBundledModel("openai-codex", "gpt-6.3-astra");
const hasFfmpeg = Boolean(findMediaBinary("ffmpeg") && findMediaBinary("ffprobe"));

const tmp = TempDir.createSync("@native-media-");
afterAll(() => tmp.removeSync());
const files = { getArtifactsDir: () => tmp.join("artifacts"), getSessionId: () => "s" };

function request(...blocks: UserContentBlock[]): Context {
	return { messages: blocks.map((block, timestamp) => ({ role: "user", content: [block], timestamp })) };
}
const blocksOf = (context: Context) => context.messages.flatMap(message => message.content as UserContentBlock[]);
const video = (sourcePath: string, mimeType = "video/mp4"): VideoReferenceContent => ({
	type: "video",
	videoId: path.basename(sourcePath),
	sourcePath,
	mimeType,
	preview: { type: "image", data: "c2hlZXQ=", mimeType: "image/png" },
	metadata: { durationSeconds: 10 },
});
const mp3 = (data: string): AudioContent => ({ type: "audio", data, mimeType: "audio/mpeg", durationSeconds: 10 });

/** History of a user turn whose only attachment is a pasted video, shown as the contact sheet `image`. */
function pasted(keptPath: string, image: ImageContent): AgentMessage[] {
	const mimeType = videoModule.videoMimeForPath(keptPath);
	const details = { index: 1, ref: 1, path: `/tmp/${path.basename(keptPath)}`, keptPath, videoId: "vid_1", mimeType };
	return [
		{
			role: "custom",
			customType: "video-attachment",
			content: `Source path: ${details.path}`,
			details,
			display: false,
			attribution: "user",
			timestamp: 1,
		},
		{ role: "user", richText: [{ type: "video", n: 1, ref: 1 }], content: [image], timestamp: 2 },
	];
}

describe("request media", () => {
	it("loads the bytes of referenced videos into the request only", async () => {
		const file = tmp.join("a.mp4");
		await Bun.write(file, "bytes");
		const context = request(video(file), video(tmp.join("gone.mp4")), video(file, "video/x-matroska"));
		const sent = blocksOf(await loadProviderMedia(context, gemini, 0, files));
		expect(sent.map(block => block.type === "video" && block.data)).toEqual([btoa("bytes"), undefined, undefined]);
		expect(blocksOf(context)[0]).not.toHaveProperty("data");
		expect(await loadProviderMedia(context, textModel, 0, files)).toBe(context);
	});

	it("leaves out the oldest clips over the limit, and any clip larger than it", async () => {
		const budget = inlineMediaBudget(gemini);
		const [big, old, recent] = [mp3("A".repeat(budget + 4)), mp3("B".repeat(budget - 4)), mp3("CCCCCCCC")];
		const sent = blocksOf(await loadProviderMedia(request(old, recent), gemini, 0, files));
		expect(sent.map(block => block.type)).toEqual(["text", "audio"]);
		if (!hasFfmpeg) return;
		// Not decodable, so converting it to something smaller fails too.
		expect(blocksOf(await loadProviderMedia(request(big, recent), gemini, 0, files))[0]?.type).toBe("text");
	});

	it("still sends the request when a conversion fails unexpectedly", async () => {
		const failing = spyOn(audioModule, "transcodeToMp3").mockRejectedValue(new Error("ENOSPC"));
		try {
			const flac: AudioContent = { type: "audio", data: "AAAA", mimeType: "audio/ogg", sourcePath: "secret.ogg" };
			for (let i = 0; i < 2; i++) {
				const [sent] = blocksOf(await loadProviderMedia(request(flac), gemini, 0, files));
				expect(sent).toEqual({ type: "text", text: "[audio omitted: it could not be converted]" });
			}
		} finally {
			failing.mockRestore();
		}
	});

	it("asks for ffmpeg, not a smaller file, when a clip cannot be cut", async () => {
		const missing = spyOn(videoModule, "findMediaBinary").mockReturnValue(undefined);
		try {
			const file = tmp.join("small.m4a");
			await Bun.write(file, "bytes");
			const clip = audioModule.prepareAudioContent(file, { range: { start: 2, end: 5 } });
			await expect(clip).rejects.toThrow("requires ffmpeg");
		} finally {
			missing.mockRestore();
		}
	});

	it("prices clips by length only for models that are sent them", () => {
		const tokens = (model: Model, block: UserContentBlock) =>
			new Tokenizer(model).countMessage({ role: "user", content: [block], timestamp: 1 });
		expect(tokens(gemini, mp3("AAAA")) - tokens(textModel, mp3("AAAA"))).toBe(320);
		expect(tokens(gemini, video("a.mp4")) - tokens(textModel, video("a.mp4"))).toBe(2950);
		const oversized = { ...video("a.mp4"), metadata: { durationSeconds: 3600, fileSize: inlineMediaBudget(gemini) } };
		expect(tokens(gemini, oversized)).toBe(tokens(textModel, oversized));
		expect(new Tokenizer(gemini).countsAlike(textModel)).toBe(false);
	});

	it("sends a pasted video as the video, and no contact sheet when images are blocked", () => {
		const image = { type: "image" as const, data: "c2hlZXQ=", mimeType: "image/png" };
		const history = pasted("local://demo.mp4", image);
		const kinds = (model: Model) => blocksOf({ messages: convertToLlm(history, model) }).map(block => block.type);
		expect(kinds(gemini)).toContain("video");
		expect(kinds(textModel)).not.toContain("video");
		const blocked = replaceLlmImagesWithText(convertToLlm(history, gemini), "[blocked]");
		expect(JSON.stringify(blocked)).not.toContain("c2hlZXQ=");
	});
});

describe.skipIf(!hasFfmpeg)("reading audio and video", () => {
	const clip = tmp.join("clip.mp4");
	const recording = tmp.join("speech.m4a");
	const session = (model: Model): ToolSession =>
		({
			cwd: tmp.path(),
			hasUI: false,
			getSessionFile: () => null,
			...files,
			getSessionSpawns: () => null,
			getActiveModel: () => model,
			keepMediaFile: (file: string, kind: "video" | "audio") => persistSessionMediaFile(file, kind, files),
			settings: Settings.isolated({ "images.noAutoResize": true, "fetch.enabled": true }),
		}) as unknown as ToolSession;
	const read = (target: string, model = gemini) => new ReadTool(session(model)).execute("call", { path: target });

	beforeAll(async () => {
		const tone = ["-f", "lavfi", "-i", "sine=duration=12"];
		await runFfmpeg([
			"-f",
			"lavfi",
			"-i",
			"testsrc=duration=12:size=321x240:rate=10",
			...tone,
			"-pix_fmt",
			"yuv444p",
			clip,
		]);
		await runFfmpeg(["-i", clip, "-c", "copy", tmp.join("clip.mkv")]);
		await runFfmpeg([...tone, recording]);
	});

	it("attaches a video, a clip of it, or an MKV as a stored file the model can take", async () => {
		for (const [target, seconds] of [
			["clip.mp4", 12],
			["clip.mp4:2-5", 3],
			["clip.mp4:0:02-0:05", 3],
			["clip.mkv", 12],
		] as const) {
			const { content } = await read(tmp.join(target));
			const block = content.find(item => item.type === "video");
			if (!block) throw new Error(`no video for ${target}`);
			expect(block).toMatchObject({ mimeType: "video/mp4", metadata: { hasAudio: true } });
			expect(block).not.toHaveProperty("data");
			const probed = await probeVideo(resolveSessionMediaPath(block.sourcePath, files)!);
			expect(probed.durationSec).toBeCloseTo(seconds, 0);
			expect(blocksOf(await loadProviderMedia(request(block), gemini, 0, files))[0]).toHaveProperty("data");
		}
	});

	it("sends @-mentioned videos as video, converting other containers once", async () => {
		await runFfmpeg(["-i", clip, "-t", "2", "-c:v", "mpeg4", "-c:a", "mp3", tmp.join("old.avi")]);
		const keepMediaFile = (file: string, kind: "video" | "audio") => persistSessionMediaFile(file, kind, files);
		const names = ["clip.mp4", "clip.mkv", "old.avi"];
		const mentions = await generateFileMentionMessages(names, tmp.path(), { keepMediaFile });
		const history = convertToLlm(mentions, gemini);
		const videos = blocksOf({ messages: history }).filter(block => block.type === "video");
		expect(videos).toHaveLength(3);
		const load = async () => {
			const { messages } = await loadProviderMedia({ messages: history }, gemini, 0, files);
			return blocksOf({ messages }).filter(block => block.type === "video");
		};
		const convert = spyOn(videoModule, "writeMp4");
		try {
			const sent = await load();
			for (const block of sent) {
				expect(block.mimeType).toBe("video/mp4");
				const file = tmp.join("sent.mp4");
				await Bun.write(file, Buffer.from(block.data ?? "", "base64"));
				expect((await probeVideo(file)).videoCodec).toBe("h264");
			}
			expect(await load()).toEqual(sent);
			// The MKV and the AVI, once each across both requests.
			expect(convert).toHaveBeenCalledTimes(2);
		} finally {
			convert.mockRestore();
		}
		const grid = JSON.stringify(
			convertGoogleMessages(textModel as Model<"google-generative-ai">, {
				messages: convertToLlm(mentions, textModel),
			}),
		);
		for (const video of videos) expect(grid).toContain(video.preview!.data);
		expect(grid).not.toContain('"mimeType":"video/');
	});

	it("converts a pasted MKV", async () => {
		const kept = (await persistSessionMediaFile(tmp.join("clip.mkv"), "video", files))!;
		const history = convertToLlm(
			pasted(kept.url, { type: "image", data: "c2hlZXQ=", mimeType: "image/png" }),
			gemini,
		);
		const sent = blocksOf(await loadProviderMedia({ messages: history }, gemini, 0, files));
		expect(sent.find(block => block.type === "video")).toMatchObject({
			mimeType: "video/mp4",
			data: (await Bun.file(`${kept.filePath}.mp4`).bytes()).toBase64(),
		});
	});

	it("keeps the contact sheet for a video that cannot be converted or is over the limit", async () => {
		await Bun.write(tmp.join("broken.mkv"), "not a video");
		const big = tmp.join("big.mkv");
		await Bun.write(big, Buffer.alloc(inlineMediaBudget(gemini)));
		const blocks: VideoReferenceContent[] = [];
		for (const file of [tmp.join("broken.mkv"), big]) {
			blocks.push(video((await persistSessionMediaFile(file, "video", files))!.url, "video/x-matroska"));
		}
		const convert = spyOn(videoModule, "writeMp4");
		try {
			for (let i = 0; i < 2; i++) {
				const context = await loadProviderMedia(request(...blocks), gemini, 0, files);
				expect(blocksOf(context)).toEqual(blocks);
			}
			expect(convert).not.toHaveBeenCalled();
		} finally {
			convert.mockRestore();
		}
	});

	it("reads audio and video URLs like local files, clips included", async () => {
		const bytes = { mp4: await Bun.file(clip).bytes(), m4a: await Bun.file(recording).bytes() };
		const readUrl = async (url: string, contentType: string, body: Uint8Array, model = gemini) => {
			const target = session(model);
			let sent = false;
			target.fetch = (async () => {
				const pull = (controller: ReadableStreamDefaultController<Uint8Array>) => {
					sent = true;
					controller.enqueue(new Uint8Array(body));
					controller.close();
				};
				return new Response(new ReadableStream({ pull }, { highWaterMark: 0 }), {
					headers: { "content-type": contentType },
				});
			}) as unknown as typeof target.fetch;
			const result = await new ReadTool(target).execute("call", { path: url });
			return { ...result, sent };
		};
		for (const [url, type, seconds] of [
			["https://example.com/a.mp4", "video/mp4", 12],
			["https://example.com/a.mp4:0:02-0:05", "application/octet-stream", 3],
			["https://example.com/a?id=1:2-5", "video/mp4", 3],
		] as const) {
			const { content, details } = await readUrl(url, type, bytes.mp4);
			const block = content.find(item => item.type === "video");
			if (!block) throw new Error(`no video for ${url}: ${JSON.stringify(content).slice(0, 300)}`);
			expect(block.metadata?.durationSeconds).toBeCloseTo(seconds, 0);
			expect(details).toMatchObject({ kind: "url", method: "video" });
			expect(JSON.stringify(content)).not.toContain("pi-fetch-media");
			// The download is gone; the session's copy is what the request loads.
			expect(blocksOf(await loadProviderMedia(request(block), gemini, 0, files))[0]).toHaveProperty("data");
		}
		const still = await readUrl("https://example.com/a?id=1:5", "video/mp4", bytes.mp4);
		expect(still.content[0]).toMatchObject({ text: expect.stringContaining("(frame 5)") });
		const heard = await readUrl("https://example.com/a.m4a:2-5", "audio/mp4", bytes.m4a);
		expect(heard.content.find(item => item.type === "audio")).toMatchObject({
			durationSeconds: 3,
			sourcePath: "https://example.com/a.m4a",
		});
		const unread = await readUrl("https://example.com/a.mp4", "video/mp4", bytes.mp4, textModel);
		expect(unread.content.map(item => item.type)).toEqual(["text"]);
		expect(unread.content[0]).toMatchObject({ text: expect.stringContaining("[Binary content: video/mp4") });
	});

	it("shows a model without video the frames of the clip only", async () => {
		const { content } = await read(`${clip}:2-5`, textModel);
		expect(content.map(item => item.type)).toEqual(["text", "image"]);
		expect(content[0]).toMatchObject({ text: expect.stringContaining("Duration: 3s") });
	});

	it("says so when a clip starts after the end", async () => {
		expect(read(`${clip}:60-70`)).rejects.toThrow();
		expect(read(`${recording}:60-70`)).rejects.toThrow("starts after");
	});

	it("attaches a clip of a recording as MP3", async () => {
		for (const range of ["2-5", "0:02-0:05"]) {
			const { content } = await read(`${recording}:${range}`);
			expect(content.find(item => item.type === "audio")).toMatchObject({
				mimeType: "audio/mpeg",
				durationSeconds: 3,
			});
		}
	});

	it("converts M4A history to MP3 once when the model takes no M4A", async () => {
		const block = (await read(recording)).content.find(item => item.type === "audio")!;
		expect(block.mimeType).toBe("audio/mp4");
		const [first] = blocksOf(await loadProviderMedia(request(block), gemini, 0, files));
		const [again] = blocksOf(await loadProviderMedia(request(block), gemini, 0, files));
		expect(first).toMatchObject({ type: "audio", mimeType: "audio/mpeg" });
		expect(again).toBe(first!);
	});

	it("limits each recording to what the model takes", async () => {
		const lecture = tmp.join("lecture.mp3");
		await runFfmpeg(["-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono:d=1260", "-b:a", "8k", lecture]);
		const { content } = await read(lecture);
		expect(content.find(item => item.type === "audio")?.durationSeconds).toBeCloseTo(1260, 0);
		expect(read(lecture, astra)).rejects.toThrow("20m 0s limit");

		const mentioned = async (model?: Model) => {
			const [message] = await generateFileMentionMessages(["lecture.mp3"], tmp.path(), { model });
			return message?.role === "fileMention" && message.files.some(file => file.audio !== undefined);
		};
		expect(await mentioned(gemini)).toBe(true);
		expect(await mentioned()).toBe(false);
	});

	it("refuses a recording that seems too long when ffmpeg is missing to measure it", async () => {
		const lecture = tmp.join("no-header.mp3");
		const silence = ["-f", "lavfi", "-i", "anullsrc=r=8000:cl=mono:d=1260"];
		await runFfmpeg([...silence, "-b:a", "8k", "-write_xing", "0", lecture]);
		const ffprobe = findMediaBinary("ffprobe");
		const missing = spyOn(videoModule, "findMediaBinary").mockImplementation(name =>
			name === "ffprobe" ? ffprobe : undefined,
		);
		try {
			await expect(audioModule.prepareAudioContent(lecture, { model: astra })).rejects.toThrow("20m 0s limit");
			// Gemini takes it, but the guess is not passed on as its length.
			const { audio } = await audioModule.prepareAudioContent(lecture, { model: gemini });
			expect(audio.durationSeconds).toBeUndefined();
		} finally {
			missing.mockRestore();
		}
	});

	it("sends Gemini a WAV over OpenAI's 50 MiB as it is, and leaves it out for Astra", async () => {
		const file = tmp.join("session.wav");
		await runFfmpeg(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo:d=220", file]);
		const { content } = await read(file, getBundledModel("google-ai-ultra", "gemini-4-neon"));
		const block = content.find(item => item.type === "audio")!;
		expect(block.mimeType).toBe("audio/wav");
		expect(block.data.length).toBeGreaterThan(audioModule.MAX_INLINE_AUDIO_DATA_URL_BYTES);
		const [sent] = blocksOf(clampProviderContextAudio(request(block), astra));
		expect(sent).toMatchObject({ type: "text", text: expect.stringContaining("exceeds the provider audio limit") });
	});

	it("measures recordings whose format states no length", async () => {
		// Noise then silence, so a guess from the opening bitrate is far too short.
		const noise = ["-f", "lavfi", "-i", "anoisesrc=duration=5"];
		const silence = ["-f", "lavfi", "-i", "anullsrc=d=55"];
		for (const [name, ...codec] of [
			["take.aac", "-c:a", "aac"],
			["take.mp3", "-q:a", "2", "-write_xing", "0"],
		] as const) {
			const file = tmp.join(name);
			await runFfmpeg([...noise, ...silence, "-filter_complex", "concat=v=0:a=1", ...codec, file]);
			const { content } = await read(file);
			expect(content.find(item => item.type === "audio")?.durationSeconds).toBeCloseTo(60, 0);
			const clip = (await read(`${file}:40-50`)).content.find(item => item.type === "audio");
			expect(clip?.durationSeconds).toBe(10);
		}
	});
});
