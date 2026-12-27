/**
 * Video selectors: bare integers are frame indices, timestamp shapes are seek positions. The read
 * tool, @mentions and composer paste share this contract — a bare `:90` stays a frame, never 90s.
 */
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	findYtDlp,
	parseVideoSelector,
	parseVideoTimestamp,
	probeVideo,
	splitVideoReadTarget,
	transcodeVideoToFile,
} from "@oh-my-pi/pi-coding-agent/utils/video";
import { $which, removeWithRetries } from "@oh-my-pi/pi-utils";

const hasFfmpeg = Boolean($which("ffmpeg") && $which("ffprobe"));

describe("video selectors", () => {
	it.each([
		["412", { kind: "frame", frame: 412 }],
		["f7", { kind: "frame", frame: 7 }],
		["frame102", { kind: "frame", frame: 102 }],
		["90s", { kind: "time", seconds: 90, raw: "90s" }],
		["1h5m42s", { kind: "time", seconds: 3942, raw: "1h5m42s" }],
		["5m30s", { kind: "time", seconds: 330, raw: "5m30s" }],
		["01:23", { kind: "time", seconds: 83, raw: "01:23" }],
		["1:02:03", { kind: "time", seconds: 3723, raw: "1:02:03" }],
		// Fractional seconds are a seek position, not a frame.
		["42.5", { kind: "time", seconds: 42.5, raw: "42.5" }],
		// A clip in seconds or timestamps; only a timestamp can leave its end open.
		["50-200", { kind: "range", start: 50, end: 200, raw: "50-200" }],
		["1h5m-1h7m", { kind: "range", start: 3900, end: 4020, raw: "1h5m-1h7m" }],
		["0-30s", { kind: "range", start: 0, end: 30, raw: "0-30s" }],
		["1:30-", { kind: "range", start: 90, end: undefined, raw: "1:30-" }],
		["50-", null],
		["200-50", null],
		["2m-1m", null],
		["raw", null],
		["img", null],
		[undefined, null],
	] as const)("parses selector %p", (selector, parsed) => {
		expect(parseVideoSelector(selector)).toEqual(parsed);
	});

	it.each([
		["5m", 300],
		["412", null],
		["abc", null],
	])("parses timestamp %p as %p seconds", (timestamp, seconds) => {
		expect(parseVideoTimestamp(timestamp)).toBe(seconds);
	});

	it.each([
		["clip.mp4:1h5m42s", { path: "clip.mp4", sel: "1h5m42s" }],
		["clip.mp4:412", { path: "clip.mp4", sel: "412" }],
		["notes.txt:12", null],
		["clip.mp4:50-200", { path: "clip.mp4", sel: "50-200" }],
		["clip.mp4:10m-15m", { path: "clip.mp4", sel: "10m-15m" }],
		["talk.mp3:1:30-2:30", { path: "talk.mp3", sel: "1:30-2:30" }],
		["talk.mp3:90s", null],
		["clip.mp4", null],
	])("splits read target %p", (target, split) => {
		expect(splitVideoReadTarget(target)).toEqual(split);
	});
});

// A yt-dlp in a package-manager fallback dir is found whatever PATH says, so the first lookup cannot miss there.
const ytDlpInFallbackDir = ["/opt/homebrew/bin/yt-dlp", "/usr/local/bin/yt-dlp"].some(file => existsSync(file));

describe.skipIf(process.platform === "win32" || ytDlpInFallbackDir)("findYtDlp", () => {
	it("finds a yt-dlp installed after an earlier lookup missed it", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-yt-dlp-"));
		const savedPath = process.env.PATH;
		try {
			process.env.PATH = dir;
			expect(findYtDlp()).toBeNull();
			const binary = path.join(dir, "yt-dlp");
			await Bun.write(binary, "#!/bin/sh\n");
			await fs.chmod(binary, 0o755);
			expect(findYtDlp()).toBe(binary);
		} finally {
			process.env.PATH = savedPath;
			await removeWithRetries(dir);
		}
	});
});

describe.skipIf(!hasFfmpeg)("transcodeVideoToFile", () => {
	it("re-encodes a video with an odd height on its first pass", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "video-transcode-"));
		try {
			const source = path.join(dir, "odd.mkv");
			const make = Bun.spawn(
				"ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc=duration=1:size=641x481:rate=5 -c:v ffv1"
					.split(" ")
					.concat(source),
			);
			expect(await make.exited).toBe(0);
			const out = path.join(dir, "clip.mp4");
			// A 481-row frame is below the 720 cap; yuv420p rejects it unless the height is rounded to even.
			await transcodeVideoToFile(source, undefined, 64 * 1024 * 1024, out);
			const meta = await probeVideo(out);
			expect([meta.width, meta.height]).toEqual([640, 480]);
		} finally {
			await removeWithRetries(dir);
		}
	});

	it("stops a pass once its output passes the limit", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "video-transcode-"));
		try {
			const source = path.join(dir, "noise.mkv");
			// Random noise does not compress: 40 one-second frames encode far past the limit at every height.
			const make = Bun.spawn([
				"ffmpeg",
				"-hide_banner",
				"-loglevel",
				"error",
				"-y",
				"-f",
				"lavfi",
				"-i",
				"nullsrc=size=1280x720:rate=1:duration=40,geq=random(1)*255:128:128",
				"-c:v",
				"ffv1",
				source,
			]);
			expect(await make.exited).toBe(0);
			const out = path.join(dir, "clip.mp4");
			const maxBytes = 64 * 1024;
			await expect(transcodeVideoToFile(source, undefined, maxBytes, out)).rejects.toThrow("too large");
			// The last pass was cut near the limit (plus what the muxer flushes on stop) instead of writing the whole
			// multi-megabyte re-encode.
			expect(Bun.file(out).size).toBeLessThan(maxBytes + 512 * 1024);
		} finally {
			await removeWithRetries(dir);
		}
	});
});
