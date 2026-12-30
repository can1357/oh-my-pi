import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
	AudioContent,
	completeSimple,
	Context,
	ImageContent,
	Model,
	ModelSpec,
	VideoReferenceContent,
} from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { resolveBlobRefsInEntriesSync } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { prepareEntryForPersistence } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/registry";
import { VideoReadTool } from "@oh-my-pi/pi-coding-agent/tools/video-read";
import { formatAtomChip } from "@oh-my-pi/pi-coding-agent/atoms";
import { buildAtomHovercard } from "@oh-my-pi/pi-coding-agent/ui/transcript/atom-hovercard";
import {
	AUDIO_WAVEFORM_BINS,
	AudioError,
	measureAudio,
	prepareAudioContent,
} from "@oh-my-pi/pi-coding-agent/utils/audio";
import { generateFileMentionMessages } from "@oh-my-pi/pi-coding-agent/utils/file-mentions";
import { presetSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { persistSessionMediaFile, resolveSessionMediaPath } from "@oh-my-pi/pi-coding-agent/utils/media-file";
import { findMediaBinary, runFfmpeg } from "@oh-my-pi/pi-coding-agent/utils/video";
import { executeVideoRead, probeVideoReadMetadata } from "@oh-my-pi/pi-coding-agent/utils/video-read";
import { rejectionOf } from "./helpers/rejection";
import { resultText, toolSession } from "./helpers/Ucodingagen5";
import { assistantMessage } from "./helpers/ucodingagen14";

const hasFfmpeg = Boolean(findMediaBinary("ffmpeg") && findMediaBinary("ffprobe"));
const describeMedia = hasFfmpeg ? describe : describe.skip;

const astraModel: Model<"openai-responses"> = buildModel({
	id: "gpt-6.3-astra",
	name: "GPT-6.3 Astra",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
	contextWindow: 1_050_000,
	maxTokens: 128_000,
} as ModelSpec<"openai-responses">);

const nonMediaModel: Model<"openai-responses"> = buildModel({
	id: "gpt-6.2-astra",
	name: "GPT-6.2 Astra",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
	contextWindow: 1_050_000,
	maxTokens: 128_000,
} as ModelSpec<"openai-responses">);

describeMedia("client-side video_read and native audio understanding", () => {
	let tmpDir: string;
	let artifactsDir: string;
	let avVideoPath: string;
	let silentVideoPath: string;
	let wavAudioPath: string;
	let flacAudioPath: string;

	beforeAll(async () => {
		tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-av-test-"));
		artifactsDir = path.join(tmpDir, "artifacts");
		await fsp.mkdir(artifactsDir, { recursive: true });
		avVideoPath = path.join(tmpDir, "clip.mp4");
		silentVideoPath = path.join(tmpDir, "silent.mp4");
		wavAudioPath = path.join(tmpDir, "tone.wav");
		flacAudioPath = path.join(tmpDir, "tone.flac");

		// Silent red for two seconds, then blue with a 440 Hz tone.
		await runFfmpeg([
			"-y",
			"-f",
			"lavfi",
			"-i",
			"color=red:s=320x240:d=2:r=10",
			"-f",
			"lavfi",
			"-i",
			"color=blue:s=320x240:d=2:r=10",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=440:duration=2,adelay=2000",
			"-filter_complex",
			"[0:v][1:v]concat=n=2:v=1:a=0",
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			"-c:a",
			"aac",
			avVideoPath,
		]);
		await runFfmpeg([
			"-y",
			"-f",
			"lavfi",
			"-i",
			"color=green:s=160x120:d=2:r=10",
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			silentVideoPath,
		]);
		await runFfmpeg([
			"-y",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=440:duration=2",
			"-ar",
			"16000",
			"-ac",
			"1",
			wavAudioPath,
		]);
		await runFfmpeg(["-y", "-i", wavAudioPath, "-c:a", "flac", flacAudioPath]);
	});

	afterAll(async () => {
		if (tmpDir) await fsp.rm(tmpDir, { recursive: true, force: true });
	});

	test("probes video metadata and decodes cropped/resized frames + WAV audio slices within interval bounds", async () => {
		const meta = await probeVideoReadMetadata(avVideoPath);
		expect(typeof meta).toBe("object");
		if (typeof meta === "string") throw new Error(meta);
		expect(meta.width).toBe(320);
		expect(meta.height).toBe(240);
		expect(meta.has_audio).toBe(true);
		expect(meta.duration_seconds).toBeGreaterThanOrEqual(3.8);
		expect(meta.source_fps).toBeGreaterThan(0);

		const readResult = await executeVideoRead(avVideoPath, {
			startSeconds: 1,
			endSeconds: 3,
			modalities: ["frames", "audio"],
			frames: {
				fps: 2,
				crop: { x: 10, y: 10, width: 160, height: 120 },
				size: { width: 80, height: 60 },
			},
		});
		expect(typeof readResult).toBe("object");
		if (typeof readResult === "string") throw new Error(readResult);
		expect(readResult.frames?.length).toBeGreaterThanOrEqual(2);
		let prevTs = -1;
		for (const frame of readResult.frames ?? []) {
			expect(frame.timestamp_seconds).toBeGreaterThanOrEqual(1);
			expect(frame.timestamp_seconds).toBeLessThan(3);
			expect(frame.timestamp_seconds).toBeGreaterThan(prevTs);
			expect(frame.image_url.startsWith("data:image/jpeg;base64,")).toBe(true);
			prevTs = frame.timestamp_seconds;
		}
		expect(readResult.audio?.start_seconds).toBe(1);
		expect(readResult.audio?.audio_url.startsWith("data:audio/wav;base64,")).toBe(true);

		// Silent video: omit audio when frames requested, return diagnostic when only audio requested.
		const silentBoth = await executeVideoRead(silentVideoPath, {
			startSeconds: 0,
			endSeconds: 1,
			modalities: ["frames", "audio"],
			frames: { fps: 2 },
		});
		expect(typeof silentBoth).toBe("object");
		if (typeof silentBoth !== "string") {
			expect(silentBoth.frames?.length).toBeGreaterThan(0);
			expect(silentBoth.audio).toBeUndefined();
		}
		const silentAudioOnly = await executeVideoRead(silentVideoPath, {
			startSeconds: 0,
			endSeconds: 1,
			modalities: ["audio"],
		});
		expect(silentAudioOnly).toBe("This video has no audio track.");

		// Edge-case validation returns safe diagnostics without leaking local paths.
		const badCrop = await executeVideoRead(avVideoPath, {
			startSeconds: 0,
			endSeconds: 1,
			modalities: ["frames"],
			frames: { fps: 1, crop: { x: 300, y: 0, width: 100, height: 100 } },
		});
		expect(typeof badCrop).toBe("string");
		expect(badCrop).not.toContain(tmpDir);

		const tooShortAudio = await executeVideoRead(avVideoPath, {
			startSeconds: 0,
			endSeconds: 0.005,
			modalities: ["audio"],
		});
		expect(tooShortAudio).toBe("Request at least 12.5 milliseconds of audio.");
	});

	test("persists a durable session video copy and restricts VideoReadTool to authorized video_ids", async () => {
		const ephemeralPath = path.join(tmpDir, "ephemeral.mp4");
		await fsp.copyFile(avVideoPath, ephemeralPath);
		const mediaSession = { getArtifactsDir: () => artifactsDir, getSessionId: () => "sess-1" };
		const kept = await persistSessionMediaFile(ephemeralPath, "video", mediaSession);
		expect(kept?.url.startsWith("local://attached-video-")).toBe(true);
		// Delete original file to prove the kept session copy remains readable.
		await fsp.unlink(ephemeralPath);
		const resolved = resolveSessionMediaPath(kept!.url, mediaSession);
		expect(resolved).toBeDefined();

		const tool = new VideoReadTool({
			cwd: tmpDir,
			resolveVideoAttachment: (id: string) => (id === "vid_1" ? resolved : undefined),
			getVideoInlineMediaBytes: () => 0,
		} as unknown as ToolSession);

		// Model-supplied raw path is refused (never opened).
		const rejected = await tool.execute("c1", { action: "metadata", video_id: avVideoPath });
		expect(rejected.providerMetadata).toEqual({
			type: "video_metadata",
			execution: "client",
			output: expect.stringContaining("Unknown video_id"),
		});

		const metaRes = await tool.execute("c2", { action: "metadata", video_id: "vid_1" });
		expect(metaRes.providerMetadata).toMatchObject({
			type: "video_metadata",
			execution: "client",
			output: { width: 320, height: 240, has_audio: true },
		});
	});

	test("prepares native WAV audio verbatim and transcodes FLAC audio to MP3", async () => {
		const native = await prepareAudioContent(wavAudioPath, { sourcePath: wavAudioPath, waveform: true });
		expect(native.transcoded).toBe(false);
		expect(native.audio.mimeType).toBe("audio/wav");
		expect(native.audio.durationSeconds).toBeGreaterThan(1.5);
		expect(native.waveform).toHaveLength(AUDIO_WAVEFORM_BINS);
		expect(Math.max(...(native.waveform ?? []))).toBe(1);

		const nativeNoWave = await prepareAudioContent(wavAudioPath, { sourcePath: wavAudioPath });
		expect(nativeNoWave.transcoded).toBe(false);
		expect(nativeNoWave.audio).toEqual(native.audio);
		expect(nativeNoWave.waveform).toBeUndefined();

		const transcoded = await prepareAudioContent(flacAudioPath, { sourcePath: flacAudioPath, waveform: true });
		expect(transcoded.transcoded).toBe(true);
		expect(transcoded.audio.mimeType).toBe("audio/mpeg");
		expect(transcoded.audio.data.length).toBeGreaterThan(0);
		expect(transcoded.waveform).toHaveLength(AUDIO_WAVEFORM_BINS);
		expect(Math.max(...(transcoded.waveform ?? []))).toBe(1);

		const transcodedNoWave = await prepareAudioContent(flacAudioPath, { sourcePath: flacAudioPath });
		expect(transcodedNoWave.transcoded).toBe(true);
		expect(transcodedNoWave.audio).toEqual(transcoded.audio);
		expect(transcodedNoWave.waveform).toBeUndefined();

		const hovercard = buildAtomHovercard({
			type: "audio",
			n: 1,
			duration: native.meta.durationSec,
			waveform: native.waveform,
			link: wavAudioPath,
		});
		expect(hovercard).toMatchObject({
			k: "col",
			c: [{ k: "meter", p: { style: "wave", size: "md", value: null, peaks: native.waveform } }, { k: "text" }],
		});

		const unicodeSymbols = presetSymbols("unicode");
		const nerdSymbols = presetSymbols("nerd");
		const asciiSymbols = presetSymbols("ascii");
		expect(formatAtomChip({ type: "audio", n: 1 }, key => unicodeSymbols[key] ?? "")).toMatchObject({
			label: "🎵 #1",
			fg: "#ff8dbc",
		});
		expect(formatAtomChip({ type: "audio", n: 1 }, key => nerdSymbols[key] ?? "").label).toBe("\uf001 #1");
		expect(formatAtomChip({ type: "audio", n: 1 }, key => asciiSymbols[key] ?? "").label).toBe("aud #1");

		const emptyPath = path.join(tmpDir, "empty.wav");
		await Bun.write(emptyPath, new Uint8Array(0));
		await expect(prepareAudioContent(emptyPath)).rejects.toBeInstanceOf(AudioError);
	});

	test("rejects an over-duration WAV in ReadTool and @-mentions without leaving a session copy", async () => {
		const caseDir = await fsp.mkdtemp(path.join(tmpDir, "overlong-"));
		const freshArtifactsDir = path.join(caseDir, "artifacts");
		await fsp.mkdir(freshArtifactsDir, { recursive: true });
		const overlongPath = path.join(caseDir, "long.wav");
		const mediaSession = { getArtifactsDir: () => freshArtifactsDir, getSessionId: () => "sess-overlong" };
		const keepMediaFile = (p: string, kind: "video" | "audio") => persistSessionMediaFile(p, kind, mediaSession);
		try {
			await runFfmpeg([
				"-y",
				"-f",
				"lavfi",
				"-i",
				"anullsrc=r=8000:cl=mono",
				"-t",
				"1201",
				"-c:a",
				"pcm_s16le",
				overlongPath,
			]);

			const tool = new ReadTool({
				cwd: caseDir,
				hasUI: false,
				settings: Settings.isolated(),
				getActiveModel: () => astraModel,
				keepMediaFile,
			} as unknown as ToolSession);
			await expect(tool.execute("overlong", { path: overlongPath })).rejects.toThrow(/exceeding the 20m/);

			const skipped: string[] = [];
			const mentions = await generateFileMentionMessages([path.basename(overlongPath)], caseDir, {
				keepMediaFile,
				onMediaSkipped: message => skipped.push(message),
			});
			expect(skipped).toEqual([expect.stringMatching(/exceeding the 20m/)]);
			expect(mentions[0]?.files[0]?.audio).toBeUndefined();
			expect(mentions[0]?.files[0]?.content).toContain("skipped auto-read");

			const entries = await fsp.readdir(freshArtifactsDir, { recursive: true });
			expect(entries.filter(entry => path.basename(entry).startsWith("attached-audio-"))).toEqual([]);
		} finally {
			await fsp.rm(caseDir, { recursive: true, force: true });
		}
	});

	for (const [kind, name, before, after, codec] of [
		["audio", "mix.wav", "sine=frequency=440:duration=2", "sine=frequency=880:duration=2", "pcm_s16le"],
		["video", "mix.avi", "color=red:s=64x64:r=4:d=2", "color=blue:s=64x64:r=4:d=2", "rawvideo"],
	] as const) {
		test(`read resets the repetition warning when ${kind} changes without changing metadata`, async () => {
			const file = path.join(tmpDir, name);
			const tool = new ReadTool(toolSession(tmpDir, { getActiveModel: () => astraModel }));
			const render = (input: string) => runFfmpeg(["-y", "-f", "lavfi", "-i", input, "-c", codec, file]);
			const read = (id: string) => tool.execute(id, { path: file });

			await render(before);
			const first = await read("first");
			await read("second");
			await render(after);
			const changed = await read("changed");
			expect(changed.details?.fileSize).toBe(first.details?.fileSize);
			expect(changed.content.find(block => block.type === kind)).not.toEqual(
				first.content.find(block => block.type === kind),
			);
			expect(resultText(await read("again"))).not.toContain("identical output");
			const repeated = resultText(await read("third"));
			expect(repeated).toContain("identical output 3 times");
			expect(repeated).not.toContain("path:A-B");
		});
	}

	test("ReadTool returns AudioContent / VideoContent on gpt-6.3-astra and degrades cleanly on earlier models", async () => {
		const mediaSession = { getArtifactsDir: () => artifactsDir, getSessionId: () => "sess-read" };
		const makeTool = (model: Model) =>
			new ReadTool({
				cwd: tmpDir,
				hasUI: false,
				settings: Settings.isolated(),
				getActiveModel: () => model,
				keepMediaFile: (p: string, kind: "video" | "audio") => persistSessionMediaFile(p, kind, mediaSession),
			} as unknown as ToolSession);

		const audioRes = await makeTool(astraModel).execute("r1", { path: wavAudioPath });
		expect(audioRes.content.some(b => b.type === "audio" && b.mimeType === "audio/wav")).toBe(true);

		const clip = await makeTool(astraModel).execute("clip", { path: `${wavAudioPath}:0-1` });
		expect(clip.content.find(b => b.type === "audio")?.durationSeconds).toBe(1);
		const firstFrame = await makeTool(astraModel).execute("frame", { path: `${avVideoPath}:0:00` });
		expect(firstFrame.content.some(b => b.type === "image")).toBe(true);

		const audioFallback = await makeTool(nonMediaModel).execute("r2", { path: wavAudioPath });
		expect(audioFallback.content.some(b => b.type === "audio")).toBe(false);
		expect(audioFallback.content[0]?.type === "text" && audioFallback.content[0].text).toContain(
			"does not support native audio input",
		);

		const videoRes = await makeTool(astraModel).execute("r3", { path: avVideoPath });
		const videoBlock = videoRes.content.find((b): b is VideoReferenceContent => b.type === "video");
		expect(videoBlock).toBeDefined();
		expect(videoBlock?.videoId.startsWith("vid_r_")).toBe(true);
		expect(videoBlock?.sourcePath.startsWith("local://attached-video-")).toBe(true);

		const videoFallback = await makeTool(nonMediaModel).execute("r4", { path: avVideoPath });
		expect(videoFallback.content.some(b => b.type === "video")).toBe(false);
		expect(videoFallback.content.some(b => b.type === "image")).toBe(true);
	});

	test("Codex gets the selected video interval's sound alongside the preview", async () => {
		const codex = getBundledModel("openai-codex", "gpt-6.3-astra");
		const tool = new ReadTool(toolSession(tmpDir, { getActiveModel: () => codex }));
		const result = await tool.execute("clip", { path: `${avVideoPath}:3-6` });
		expect(result.content.map(block => block.type)).toEqual(["text", "image", "audio"]);
		const sound = result.content.find(block => block.type === "audio");
		if (!sound) throw new Error("Missing soundtrack");
		// The clip is clamped to the last second. The first second would be silent.
		const file = path.join(tmpDir, "interval.mp3");
		await Bun.write(file, Buffer.from(sound.data, "base64"));
		const { durationSec, peakDb } = await measureAudio(file, undefined, undefined);
		expect(durationSec).toBeCloseTo(1, 0);
		expect(peakDb ?? -Infinity).toBeGreaterThan(-40);
		expect(sound.sourcePath).toBeUndefined();
	});

	test("bare previews, stills, silent clips and image-only models stay visual", async () => {
		const codex = getBundledModel("openai-codex", "gpt-6.3-astra");
		for (const [target, model] of [
			[avVideoPath, codex],
			[`${avVideoPath}:1s`, codex],
			[`${silentVideoPath}:0-1`, codex],
			[`${avVideoPath}:1-3`, nonMediaModel],
		] as const) {
			const tool = new ReadTool(toolSession(tmpDir, { getActiveModel: () => model }));
			const result = await tool.execute("preview", { path: target });
			expect(result.content.map(block => block.type)).toEqual(["text", "image"]);
		}
	});

	const astraVision = { modelRoles: { vision: "openai/gpt-6.3-astra" } };

	/** A reader with both models logged in, whose side requests are answered with `reply`. */
	function transcriptReader(
		settings: Record<string, unknown>,
		reply = "[0:00.5] Hi.",
		{ active = nonMediaModel, stopReason = "stop" as "stop" | "length" } = {},
	) {
		const requests: { model: string; context: Context }[] = [];
		const session = toolSession(tmpDir, {
			settings: Settings.isolated(settings),
			getActiveModel: () => active,
			getActiveModelString: () => `${active.provider}/${active.id}`,
			modelRegistry: {
				getAvailable: () => [nonMediaModel, astraModel],
				resolver: () => async () => "test-key",
			} as unknown as ToolSession["modelRegistry"],
		});
		const tool = new ReadTool(session, (async (model: Model, context: Context) => {
			requests.push({ model: model.id, context });
			return { ...assistantMessage([{ type: "text", text: reply }]), stopReason };
		}) as unknown as typeof completeSimple);
		return { requests, read: (target: string) => tool.execute("t", { path: path.join(tmpDir, target) }) };
	}

	test("only :transcript asks another model, and a clip's times count from the start of the file", async () => {
		const reply = "[0:00.5] First.\n**[00:00:01]** Second.\n[1.5s - 1.9s] Third.\nStill third.";
		const { requests, read } = transcriptReader(astraVision, reply);

		expect(resultText(await read("tone.wav"))).toContain("tone.wav:transcript");
		expect(resultText(await read("clip.mp4"))).toContain("clip.mp4:transcript");
		expect(resultText(await read("tone.wav:1-2"))).toContain("tone.wav:1-2:transcript");
		expect(resultText(await read("clip.mp4:1-3 "))).toContain("clip.mp4:1-3:transcript");
		expect(requests).toHaveLength(0);

		expect(resultText(await read("clip.mp4:0:01-0:03:transcript"))).toContain(
			"[00:01.5] First.\n[00:02.0] Second.\n[00:02.5] Third.\nStill third.",
		);
		expect(requests.map(request => request.model)).toEqual(["gpt-6.3-astra"]);
		expect(requests[0]?.context.messages[0]?.content).toContainEqual(
			expect.objectContaining({ type: "audio", mimeType: "audio/mpeg" }),
		);

		// Models make up speech for a muted recording, so it is never sent.
		await runFfmpeg([
			"-y",
			"-f",
			"lavfi",
			"-i",
			"anullsrc=r=16000:cl=mono",
			"-t",
			"1",
			path.join(tmpDir, "muted.wav"),
		]);
		expect(resultText(await read("muted.wav:transcript"))).toContain("is silent");

		// `-live` leaves the length out of the header, as a browser recording does.
		const tone = ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1210:sample_rate=8000"];
		await runFfmpeg([...tone, "-c:a", "flac", "-live", "1", path.join(tmpDir, "long.mkv")]);
		expect(String(await rejectionOf(read("long.mkv:transcript")))).toContain("exceeding the 20m 0s limit");
		expect(requests).toHaveLength(1);
	});

	test("a recording never goes to a logged-in model the user did not configure", async () => {
		for (const settings of [{}, { modelRoles: { vision: "openai/gpt-6.2-astra" } }]) {
			const { requests, read } = transcriptReader(settings);
			expect(resultText(await read("tone.wav"))).not.toContain(":transcript");
			expect(String(await rejectionOf(read("tone.wav:transcript")))).toContain("modelRoles.vision");
			expect(requests).toHaveLength(0);
		}
	});

	test("a recording goes to a configured fallback, and stays on an active model that takes audio", async () => {
		const fallback = transcriptReader({ "retry.fallbackChains": { vision: ["openai/gpt-6.3-astra"] } });
		await fallback.read("tone.wav:transcript");
		expect(fallback.requests.map(request => request.model)).toEqual(["gpt-6.3-astra"]);

		const other = buildModel({ ...astraModel, provider: "other", id: "gpt-6.3-astra-other" } as ModelSpec);
		const active = transcriptReader(astraVision, undefined, {
			active: { ...other, input: astraModel.input } as typeof nonMediaModel,
		});
		await active.read("tone.wav:transcript");
		expect(active.requests.map(request => request.model)).toEqual(["gpt-6.3-astra-other"]);
	});

	test("a cut-off transcript names the clip that is left, and a clip without an end is explained", async () => {
		const { requests, read } = transcriptReader(astraVision, "[0:00.5] First.\n[0:01.0] Sec", {
			stopReason: "length",
		});
		expect(resultText(await read("clip.mp4:1-3:transcript"))).toContain(":00:02.0-00:03.0:transcript");
		expect(String(await rejectionOf(read("tone.wav:5:transcript")))).toContain("Invalid clip ':5'");
		expect(String(await rejectionOf(read("clip.mp4:5:transcript")))).toContain("Invalid clip ':5'");
		expect(requests).toHaveLength(1);
	});

	test("convertToLlm projects attached video contact sheets to VideoContent on gpt-6.3-astra and preserves AudioContent", () => {
		const preview: ImageContent = { type: "image", data: "cG5n", mimeType: "image/png" };
		const audio: AudioContent = { type: "audio", data: "YXVkaW8=", mimeType: "audio/mpeg", durationSeconds: 10 };
		const messages: AgentMessage[] = [
			{
				role: "custom",
				customType: "video-attachment",
				content: "Source path: /tmp/demo.mp4 (video ID: `vid_1`)",
				details: {
					index: 1,
					ref: 1,
					path: "/tmp/demo.mp4",
					keptPath: "local://attached-video-abc.mp4",
					videoId: "vid_1",
				},
				display: false,
				attribution: "user",
				timestamp: 1,
			},
			{
				role: "user",
				richText: [{ type: "video", n: 1, ref: 1 }, " and ", { type: "audio", n: 1, ref: 1 }],
				content: [{ type: "text", text: "check" }, preview, audio],
				timestamp: 2,
			},
		];

		const astraLlm = convertToLlm(messages, astraModel);
		const astraUser = astraLlm.find(m => m.role === "user");
		expect(astraUser?.content).toEqual([
			expect.objectContaining({ type: "text" }),
			{
				type: "video",
				videoId: "vid_1",
				sourcePath: "local://attached-video-abc.mp4",
				mimeType: "video/mp4",
				preview,
			},
			audio,
		]);

		const prevLlm = convertToLlm(messages, nonMediaModel);
		const prevUser = prevLlm.find(m => m.role === "user");
		expect(prevUser?.content).toEqual([expect.objectContaining({ type: "text" }), preview, audio]);
	});

	test("session persistence externalizes and hydrates AudioContent, VideoContent.preview, and video_read media URLs", async () => {
		const blobDir = path.join(tmpDir, "blobs");
		await fsp.mkdir(blobDir, { recursive: true });
		const store = new BlobStore(blobDir);

		const bigBase64 = "A".repeat(2048);
		const imageUrl = `data:image/jpeg;base64,${bigBase64}`;
		const audioUrl = `data:audio/wav;base64,${bigBase64}`;

		const userEntry = {
			type: "message" as const,
			id: "e1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: {
				role: "user" as const,
				content: [
					{ type: "audio" as const, data: bigBase64, mimeType: "audio/wav" },
					{
						type: "video" as const,
						videoId: "vid_1",
						sourcePath: "local://attached-video-abc.mp4",
						mimeType: "video/mp4",
						preview: { type: "image" as const, data: bigBase64, mimeType: "image/png" },
					},
				],
				timestamp: 1,
			},
		};
		const toolEntry = {
			type: "message" as const,
			id: "e2",
			parentId: "e1",
			timestamp: new Date().toISOString(),
			message: {
				role: "toolResult" as const,
				toolCallId: "call_read|vrc_1",
				toolName: "video_read",
				content: [{ type: "text" as const, text: "1 frame + audio" }],
				isError: false,
				timestamp: 2,
				providerMetadata: {
					type: "video_read" as const,
					execution: "client" as const,
					output: {
						frames: [{ timestamp_seconds: 1, image_url: imageUrl }],
						audio: { start_seconds: 1, audio_url: audioUrl },
					},
				},
			},
		};

		const persistedUser = prepareEntryForPersistence(userEntry, store) as typeof userEntry;
		const persistedTool = prepareEntryForPersistence(toolEntry, store) as typeof toolEntry;

		expect(
			persistedUser.message.content[0].type === "audio" &&
				persistedUser.message.content[0].data.startsWith("blob:sha256:"),
		).toBe(true);
		const persistedVideo = persistedUser.message.content[1];
		expect(persistedVideo.type === "video" && persistedVideo.preview?.data.startsWith("blob:sha256:")).toBe(true);
		const persistedOutput = persistedTool.message.providerMetadata.output;
		expect(persistedOutput.frames?.[0]?.image_url.startsWith("blob:sha256:")).toBe(true);
		expect(persistedOutput.audio?.audio_url.startsWith("blob:sha256:")).toBe(true);

		resolveBlobRefsInEntriesSync([persistedUser, persistedTool], store);
		expect(persistedUser.message.content[0].type === "audio" && persistedUser.message.content[0].data).toBe(
			bigBase64,
		);
		expect(persistedVideo.type === "video" && persistedVideo.preview?.data).toBe(bigBase64);
		expect(persistedOutput.frames?.[0]?.image_url).toBe(imageUrl);
		expect(persistedOutput.audio?.audio_url).toBe(audioUrl);
	});
});
