import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/registry";
import { supportsViewVideo, ViewVideoTool } from "@oh-my-pi/pi-coding-agent/tools/view-video";
import { findSounds } from "@oh-my-pi/pi-coding-agent/utils/audio";
import { persistSessionMediaFile, resolveSessionMediaPath } from "@oh-my-pi/pi-coding-agent/utils/media-file";
import { findMediaBinary, runFfmpeg } from "@oh-my-pi/pi-coding-agent/utils/video";
import { findPictureChanges } from "@oh-my-pi/pi-coding-agent/utils/video-changes";
import { toolSession } from "../helpers/Ucodingagen5";

const describeMedia = findMediaBinary("ffmpeg") && findMediaBinary("ffprobe") ? describe : describe.skip;

function codexModel(id: string): Model {
	return buildModel({
		id,
		name: id,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 128_000,
	} as ModelSpec<"openai-codex-responses">);
}

/** GPT-6.3 Astra on a ChatGPT login: takes audio, refuses the native `video_read`. */
const hearing = codexModel("gpt-6.3-astra");
const deaf = codexModel("gpt-6.2-astra");

async function decode(data: string, ...args: string[]): Promise<Uint8Array> {
	const child = Bun.spawn([findMediaBinary("ffmpeg")!, "-v", "error", "-i", "-", ...args, "-"], {
		stdin: Buffer.from(data, "base64"),
		stdout: "pipe",
	});
	return new Response(child.stdout).bytes();
}

/** The gray level of a picture, which the test videos use to say when it was taken. */
const grayLevel = async (jpeg: string): Promise<number> =>
	(await decode(jpeg, "-vf", "scale=1:1:flags=area,format=gray", "-f", "rawvideo"))[0]!;

/** Whether each half second of a recording holds sound. */
async function soundPerHalfSecond(mp3: string): Promise<boolean[]> {
	const bytes = await decode(mp3, "-ac", "1", "-ar", "8000", "-f", "u8");
	return Array.from({ length: Math.round(bytes.length / 4000) }, (_, i) => {
		// The middle of the slot: MP3 frames smear the edges.
		const slot = bytes.subarray(i * 4000 + 1000, i * 4000 + 3000);
		return slot.some(sample => Math.abs(sample - 128) > 4);
	});
}

it("is offered only to a model that is sent images", () => {
	expect(supportsViewVideo(deaf)).toBe(true);
	expect(supportsViewVideo(undefined)).toBe(false);
	expect(supportsViewVideo({ ...deaf, input: ["text"] } as Model)).toBe(false);
	const stripped = buildModel({
		id: "some-model",
		name: "Declares images its transport strips",
		api: "openai-completions",
		provider: "custom",
		baseUrl: "http://localhost:8000/v1",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 8_000,
		compat: { stripImageInput: true },
	} as ModelSpec<"openai-completions">);
	expect(supportsViewVideo(stripped)).toBe(false);
});

describeMedia("view_video", () => {
	let dir: string;
	const lavfi = (source: string) => ["-f", "lavfi", "-i", source];
	const h264 = ["-c:v", "libx264", "-pix_fmt", "yuv420p"];
	/** Gray pictures and when each appears. Nothing is stored between them, or after the last, until 15 s. */
	const pictures = [
		{ from: 0, level: 0 },
		{ from: 1.3, level: 60 },
		{ from: 9, level: 140 },
		{ from: 10.6, level: 220 },
	];

	beforeAll(async () => {
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-view-video-"));
		const file = (name: string) => path.join(dir, name);
		// Written as Matroska first: straight to MP4, ffmpeg fills the gaps with copies.
		await runFfmpeg([
			"-y",
			...lavfi("color=black:s=320x240:d=12:r=10,format=gray"),
			...lavfi("anullsrc=r=16000:cl=mono:d=15"),
			"-vf",
			"geq=lum='if(lt(N,13),0,if(lt(N,90),60,if(lt(N,106),140,220)))',select='eq(n,0)+eq(n,13)+eq(n,90)+eq(n,106)',format=yuv420p",
			"-c:v",
			"libx264",
			"-c:a",
			"pcm_s16le",
			file("held.mkv"),
		]);
		await runFfmpeg(["-y", "-i", file("held.mkv"), "-c:v", "copy", "-c:a", "aac", file("held.mp4")]);
		await runFfmpeg(["-y", ...lavfi("testsrc2=s=160x120:d=4:r=30"), ...h264, file("moving.mkv")]);
		// Left half black, right half white; sound from 3 s to 6 s of 8 s.
		await runFfmpeg([
			"-y",
			...lavfi("color=black:s=640x360:d=8:r=10,drawbox=x=320:w=320:h=360:color=white:t=fill"),
			"-itsoffset",
			"3",
			...lavfi("sine=frequency=440:duration=3"),
			...h264,
			"-c:a",
			"aac",
			file("halves.mp4"),
		]);
		await runFfmpeg(["-y", ...lavfi("testsrc=s=64x48:d=130:r=5"), ...h264, file("long.mp4")]);
		// A box is there from 2 s to 2.4 s, over a still picture with the noise of a real recording.
		await runFfmpeg([
			"-y",
			...lavfi(
				"color=gray:s=640x360:d=4:r=10,noise=alls=8:allf=t,drawbox=x=400:y=200:w=40:h=20:color=white:t=fill:enable='between(n,20,23)'",
			),
			...h264,
			"-crf",
			"30",
			file("flash.mp4"),
		]);
	});

	afterAll(() => fsp.rm(dir, { recursive: true, force: true }));

	type Params = Parameters<ViewVideoTool["execute"]>[1];
	const view = (model: Model, params: Params, session: Partial<ToolSession> = {}, signal?: AbortSignal) =>
		new ViewVideoTool(toolSession(dir, { getActiveModel: () => model, ...session })).execute("call", params, signal);
	const texts = (result: AgentToolResult) =>
		result.content.flatMap(block => (block.type === "text" ? block.text : []));
	const images = (result: AgentToolResult) =>
		result.content.flatMap(block => (block.type === "image" ? block.data : []));
	const sound = (result: AgentToolResult) => result.content.find(block => block.type === "audio");

	it("puts its time before each picture and sends equal ones once", async () => {
		const result = await view(deaf, { path: "held.mp4", start: 6, end: 11, fps: 1 });
		expect(result.content.slice(1).flatMap(b => (b.type === "text" ? b.text : b.type))).toEqual([
			"6s-8s, 3 equal frames",
			"image",
			"9s-10s, 2 equal frames",
			"image",
		]);
	});

	it("sends the sound of the part, silent where there is none, to a model that takes audio", async () => {
		const across = await view(hearing, { path: "halves.mp4", start: 2, end: 4 });
		expect(sound(across)?.durationSeconds).toBe(2);
		expect(across.details?.hasAudio).toBe(true);
		expect(await soundPerHalfSecond(sound(across)!.data)).toEqual([false, false, true, true]);
		const after = await view(hearing, { path: "halves.mp4", start: 6.5, end: 8 });
		expect(await soundPerHalfSecond(sound(after)!.data)).toEqual([false, false, false]);

		expect(sound(await view(hearing, { path: "halves.mp4", end: 2, audio: false }))).toBeUndefined();
	});

	it("offers a transcript, without making one, to a model that takes no audio", async () => {
		const result = await view(
			deaf,
			{ path: "halves.mp4", start: 2, end: 4 },
			{
				settings: Settings.isolated({ modelRoles: { vision: "openai-codex/gpt-6.3-astra" } }),
				getActiveModelString: () => "openai-codex/gpt-6.2-astra",
				modelRegistry: {
					getAvailable: () => [deaf, hearing],
					resolver: () => async () => {
						throw new Error("asked another model");
					},
				} as unknown as ToolSession["modelRegistry"],
			},
		);
		expect(sound(result)).toBeUndefined();
		expect(texts(result).at(-1)).toContain("halves.mp4:2-4:transcript");
	});

	it("sizes frames by their short side and zooms into the crop", async () => {
		const header = async (params: object) => {
			const result = await view(deaf, { path: "halves.mp4", end: 1, ...params });
			return texts(result)[0]!.split("\n")[0];
		};
		expect(await header({})).toContain("640x360.");
		expect(await header({ size: 180 })).toContain("320x180.");
		expect(await header({ size: 9000 })).toContain("2000x1125.");
		expect(await header({ crop: { x: 0, y: 0, width: 0, height: 0 } })).toContain("640x360.");

		for (const [x, level] of [
			[0, 0],
			[321, 255],
		] as const) {
			const crop = { x, y: 0, width: 101, height: 201 };
			const result = await view(deaf, { path: "halves.mp4", end: 1, size: 303, crop });
			expect(texts(result)[0]).toContain(`303x603 of only the area at x ${x}, y 0, 101x201.`);
			expect(Math.abs((await grayLevel(images(result)[0]!)) - level)).toBeLessThan(20);
		}
	});

	it("lists when and where the picture changed between the frames it returns", async () => {
		const lists = async (params: object) =>
			texts(await view(deaf, { path: "flash.mp4", fps: 0.25, ...params }))[0]!
				.split("\n")
				.slice(1);
		expect(await lists({})).toEqual([
			"Picture changes, measured at 30 frames per second, with the area in source pixels:",
			"2s, 2.4s at x 400, y 200, 40x24",
		]);
		expect(await lists({ crop: { x: 380, y: 180, width: 100, height: 100 }, start: 2.2 })).toEqual([
			"Picture changes in the crop, measured at 30 frames per second, with the area in source pixels:",
			"2.4s at x 396, y 196, 48x24",
		]);
		expect(await lists({ crop: { x: 0, y: 0, width: 100, height: 100 } })).toEqual([
			"Picture changes in the crop, measured at 30 frames per second: none.",
		]);
	});

	it("times changes exactly in a recording that stores few frames, and joins a movement into one", async () => {
		const video = { width: 320, height: 240, source_fps: 0.3 };
		const held = await findPictureChanges(path.join(dir, "held.mp4"), video, 0, 15);
		expect(held.areas).toHaveLength(1);
		expect(held.areas[0]!.changes.map(change => [Number(change.start.toFixed(2)), change.count])).toEqual([
			[1.3, 1],
			[9, 1],
			[10.6, 1],
		]);
		const size = { width: 160, height: 120, source_fps: 30 };
		const moving = await findPictureChanges(path.join(dir, "moving.mkv"), size, 0, 4);
		expect(moving.areas.length).toBeLessThan(4);
		expect(moving.areas[0]!.changes[0]!.count).toBeGreaterThan(50);
	});

	it("sees a slow fade, and lists a blinking cursor once beside a real change", async () => {
		const size = { width: 640, height: 360, source_fps: 30 };
		const fade = path.join(dir, "fade.mp4");
		await runFfmpeg(["-y", ...lavfi("color=white:s=640x360:d=4:r=30,fade=in:st=1:d=2"), ...h264, fade]);
		const [change, ...others] = (await findPictureChanges(fade, size, 0, 4)).areas.flatMap(area => area.changes);
		expect(others).toEqual([]);
		expect(change!.start).toBeWithin(1, 1.3);
		expect(change!.end).toBeWithin(2.7, 3.01);

		const cursor = "drawbox=x=40:y=40:w=8:h=16:color=black:t=fill:enable='lt(mod(t,1),0.5)'";
		const box = "drawbox=x=400:y=200:w=80:h=40:color=red:t=fill:enable='gte(t,15)'";
		await runFfmpeg([
			"-y",
			...lavfi(`color=white:s=640x360:d=20:r=30,${cursor},${box}`),
			...h264,
			path.join(dir, "cursor.mp4"),
		]);
		const lines = texts(await view(deaf, { path: "cursor.mp4", fps: 0.1 }))[0]!
			.split("\n")
			.slice(2);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toStartWith("0.5s, 1s, 1.5s, 2s, 2.5s, … 19.5s (39 times in all) at x 40, y 40");
		expect(lines[1]).toBe("15s at x 400, y 200, 80x40");
	});

	it("says so when a part is too long to measure", async () => {
		await runFfmpeg([
			"-y",
			...lavfi("color=black:s=64x48:d=1201:r=1"),
			...lavfi("anullsrc=r=8000:cl=mono:d=1201"),
			...h264,
			path.join(dir, "hours.mp4"),
		]);
		const [text] = texts(await view(deaf, { path: "hours.mp4", fps: 0.01 }));
		expect(text).toContain("Picture changes: not measured, the part is longer than 5 minutes.");
		expect(text).toContain("Sound: not measured, the part is longer than 20 minutes.");
	});

	it("measures when there is sound", async () => {
		const file = path.join(dir, "halves.mp4");
		for (const [start, end, expected] of [
			[0, 8, [3, 6]],
			[2, 4, [3, 4]],
			[4, 5, [4, 5]],
			// Just before it, and too short a silence to notice.
			[2.95, 4, [3, 4]],
			[1, 1.01, undefined],
			[6.5, 8, undefined],
		] as const) {
			const sounds = await findSounds(file, { start, end });
			expect(sounds).toHaveLength(expected ? 1 : 0);
			if (!expected) continue;
			expect(sounds[0]!.start).toBeCloseTo(expected[0], 2);
			expect(sounds[0]!.end).toBeCloseTo(expected[1], 1);
		}
	});

	describe("to a model that samples video at a given rate", () => {
		const gemini = buildModel({
			id: "gemini-4-neon",
			name: "Gemini",
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			reasoning: true,
			input: ["text", "image", "audio", "video"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 64_000,
		} as ModelSpec<"google-generative-ai">);
		const store = () => ({ getArtifactsDir: () => path.join(dir, "artifacts"), getSessionId: () => "session" });
		const saved: Partial<ToolSession> = {
			getArtifactsDir: () => path.join(dir, "artifacts"),
			keepMediaFile: (file, kind) => persistSessionMediaFile(file, kind, store()),
		};

		it("sends the frames as one clip with their rate", async () => {
			const result = await view(gemini, { path: "held.mp4", start: 8, end: 12, fps: 2 }, saved);
			expect(images(result)).toHaveLength(0);
			expect(texts(result)[1]).toContain("starts at 8s of the video: add 8");
			const clip = result.content.find(block => block.type === "video")!;
			expect(clip).toMatchObject({ mimeType: "video/mp4", samplingFps: 2, metadata: { durationSeconds: 4 } });
			const file = resolveSessionMediaPath(clip.sourcePath, store())!;
			const data = (await Bun.file(file).bytes()).toBase64();
			const levels = await decode(data, "-vf", "scale=1:1:flags=area,format=gray", "-f", "rawvideo");
			expect(Array.from(levels, level => pictures.findIndex(p => Math.abs(p.level - level) < 20))).toEqual([
				1, 1, 2, 2, 2, 2, 3, 3,
			]);
		});

		it("shows a clip of one frame to a model without video too", async () => {
			const result = await view(gemini, { path: "held.mp4", start: 1, end: 1.01 }, saved);
			const clip = result.content.find(block => block.type === "video")!;
			expect(Math.abs((await grayLevel(clip.preview!.data)) - pictures[0]!.level)).toBeLessThan(20);
		});

		it("refuses a clip that a request cannot carry", async () => {
			await runFfmpeg([
				"-y",
				...lavfi("color=gray:s=1280x720:d=3:r=24,noise=alls=100:allf=t"),
				...h264,
				"-preset",
				"ultrafast",
				"-crf",
				"10",
				path.join(dir, "noise.mp4"),
			]);
			const params = { path: "noise.mp4", fps: 24, size: 1080 };
			await expect(view(gemini, params, saved)).rejects.toThrow(/The clip is .* MB.*Use a smaller size/);
		});

		it("sends a clip at the highest rate Google samples when asked for more", async () => {
			const result = await view(gemini, { path: "moving.mkv", end: 1, fps: 30 }, saved);
			expect(images(result)).toHaveLength(0);
			expect(texts(result)[0]).toContain("Frames at 24 fps");
			expect(result.content.find(block => block.type === "video")).toMatchObject({ samplingFps: 24 });
		});

		it("sends pictures when the session keeps no files", async () => {
			const result = await view(gemini, { path: "held.mp4", end: 4 });
			expect(images(result).length).toBeGreaterThan(0);
			expect(result.content.some(block => block.type === "video")).toBe(false);
		});
	});

	it("spreads the default rate over a long part, and refuses a rate that would return too many frames", async () => {
		for (const end of [undefined, 65.49]) {
			expect((await view(deaf, { path: "long.mp4", end })).details?.frameCount).toBe(40);
		}
		await expect(view(deaf, { path: "long.mp4", fps: 1 })).rejects.toThrow(/at most 40.*fps 0\.307 or less/);
		expect((await view(deaf, { path: "long.mp4", fps: 0.307 })).details?.frameCount).toBe(40);
	});

	it("explains what it cannot open or show", async () => {
		await Bun.write(path.join(dir, "notes.txt"), "not a video");
		for (const [params, message] of [
			[{ path: "halves.mp4", start: 9 }, "which is 8s long"],
			[{ path: "halves.mp4", start: 3, end: 2 }, "which is 8s long"],
			[
				{ path: "halves.mp4", crop: { x: 600, y: 0, width: 100, height: 100 } },
				"crop inside the display dimensions",
			],
			[{ path: "nope.mp4" }, "Video not found: nope.mp4"],
			[{ path: "notes.txt" }, "not a video type"],
			[{ path: "." }, "is a directory"],
		] as [Params, string][]) {
			await expect(view(deaf, params)).rejects.toThrow(message);
		}
	});

	it("stops when the call is cancelled", async () => {
		await expect(view(deaf, { path: "long.mp4" }, {}, AbortSignal.abort())).rejects.toThrow();
	});
});
