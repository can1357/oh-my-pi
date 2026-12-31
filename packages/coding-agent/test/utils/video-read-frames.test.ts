import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { findMediaBinary, runFfmpeg } from "@oh-my-pi/pi-coding-agent/utils/video";
import { executeVideoRead } from "@oh-my-pi/pi-coding-agent/utils/video-read";

const describeMedia = findMediaBinary("ffmpeg") && findMediaBinary("ffprobe") ? describe : describe.skip;

/** The gray level of a picture, which the test videos use to say when it was taken. */
async function grayLevel(jpeg: string): Promise<number> {
	const child = Bun.spawn(
		[
			findMediaBinary("ffmpeg")!,
			"-v",
			"error",
			"-i",
			"-",
			"-vf",
			"scale=1:1:flags=area,format=gray",
			"-f",
			"rawvideo",
			"-",
		],
		{ stdin: Buffer.from(jpeg, "base64"), stdout: "pipe" },
	);
	return (await new Response(child.stdout).bytes())[0]!;
}

describeMedia("the frames of video_read", () => {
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
		dir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-video-read-"));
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
	});

	afterAll(() => fsp.rm(dir, { recursive: true, force: true }));

	it.each(["held.mp4", "held.mkv"])("shows the picture that was on screen at each time in %s", async name => {
		for (const [start, end, times] of [
			[0, 15, Array.from({ length: 15 }, (_, i) => i)],
			// Appeared long before the part starts.
			[5, 8, [5, 6, 7]],
			// Nothing is stored in or after it.
			[12, 14.5, [12, 13, 14]],
			[0, 1.25, [0, 1]],
		] as const) {
			const output = await executeVideoRead(path.join(dir, name), {
				startSeconds: start,
				endSeconds: end,
				modalities: ["frames"],
				frames: { fps: 1 },
			});
			if (typeof output === "string") throw new Error(output);
			const frames = output.frames ?? [];
			expect(frames.map(frame => frame.timestamp_seconds)).toEqual([...times]);
			for (const frame of frames) {
				const shown = pictures.findLast(picture => picture.from <= frame.timestamp_seconds)!;
				const level = await grayLevel(frame.image_url.split(",")[1]!);
				expect(Math.abs(level - shown.level), `picture at ${frame.timestamp_seconds}s`).toBeLessThan(20);
			}
		}
	});

	it("returns every stored picture at the video's own frame rate", async () => {
		// Matroska keeps whole milliseconds, so most of its frames lie a little off a 1/30 s step.
		const output = await executeVideoRead(path.join(dir, "moving.mkv"), {
			startSeconds: 1,
			endSeconds: 2,
			modalities: ["frames"],
			frames: { fps: 30 },
		});
		if (typeof output === "string") throw new Error(output);
		expect(new Set(output.frames!.map(frame => frame.image_url)).size).toBe(30);
	});

	it("starts right in a file whose frames before a keyframe need it", async () => {
		const file = path.join(dir, "open-gop.mp4");
		// Brighter by 3 levels with each frame, a keyframe at 1 s.
		await runFfmpeg([
			"-y",
			...lavfi("color=white:s=64x48:d=2:r=30,geq=lum='16+N*3':cb=128:cr=128"),
			...h264,
			"-g",
			"30",
			"-sc_threshold",
			"0",
			"-bf",
			"3",
			"-x264-params",
			"open-gop=1",
			file,
		]);
		const sample = async (startSeconds: number, endSeconds: number) => {
			const output = await executeVideoRead(file, {
				startSeconds,
				endSeconds,
				modalities: ["frames"],
				frames: { fps: 30 },
			});
			if (typeof output === "string") throw new Error(output);
			return Promise.all(output.frames!.map(frame => grayLevel(frame.image_url.split(",")[1]!)));
		};
		const whole = await sample(0, 2);
		for (const first of [26, 27, 28, 29, 30, 31, 55]) {
			const [level] = await sample(first / 30, first / 30 + 0.02);
			expect(Math.abs(level! - whole[first]!), `frame ${first}`).toBeLessThan(2);
		}
	});
});
