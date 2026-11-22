/**
 * Video selectors: bare integers are frame indices, timestamp shapes are seek positions. The read
 * tool, @mentions and composer paste share this contract — a bare `:90` stays a frame, never 90s.
 *
 * Under the OS sandbox the media binaries never open the path themselves: they read the verified
 * file as stdin, or on ffmpeg before 6.0 a private copy made once per operation. The contained
 * cases skip where no sandbox backend (or, for the stdin cases, an ffmpeg 6.0+ on PATH) exists.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { withContainedFileAccess } from "@oh-my-pi/pi-coding-agent/sandbox/file-access";
import {
	buildVideoContactSheetPng,
	extractVideoFramePng,
	formatMediaTimestamp,
	parseVideoSelector,
	parseVideoTimestamp,
	probeVideo,
	splitVideoReadTarget,
	type VideoMetadata,
} from "@oh-my-pi/pi-coding-agent/utils/video";
import {
	beginContainedSandboxTest,
	type ContainedSandboxTest,
	containedToolSession,
	endContainedSandboxTest,
	SANDBOX_BACKEND_PRESENT,
} from "../helpers/sandbox-test-state";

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
		// Other line selectors stay text selector errors.
		["50-200", { kind: "range", start: 50, end: 200 }],
		["200-50", null],
		["raw", null],
		["img", null],
		[undefined, null],
	] as const)("parses selector %p", (selector, parsed) => {
		expect(parseVideoSelector(selector)).toEqual(parsed);
	});

	it.each([74.6, 4503.2])("labels %p seconds as a selector for that frame", seconds => {
		expect(parseVideoSelector(formatMediaTimestamp(seconds))).toMatchObject({ kind: "time", seconds });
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
		["talk.mp3:1:30-2:30", { path: "talk.mp3", sel: "1:30-2:30" }],
		["talk.mp3:90s", null],
		["clip.mp4", null],
	])("splits read target %p", (target, split) => {
		expect(splitVideoReadTarget(target)).toEqual(split);
	});
});

/** Major version of the `ffmpeg`/`ffprobe` on PATH; undefined when absent or unnumbered. */
function binaryMajor(name: "ffmpeg" | "ffprobe"): number | undefined {
	try {
		const out = Bun.spawnSync([name, "-version"]).stdout.toString();
		const match = /^\S+ version n?(\d+)\./.exec(out);
		return match ? Number(match[1]) : undefined;
	} catch {
		return undefined;
	}
}

const modernMedia = (binaryMajor("ffmpeg") ?? 0) >= 6 && (binaryMajor("ffprobe") ?? 0) >= 6;

let fixture: ContainedSandboxTest;
let workspace: string;

describe.skipIf(!SANDBOX_BACKEND_PRESENT || process.platform === "win32")("media input under the OS sandbox", () => {
	beforeEach(async () => {
		fixture = await beginContainedSandboxTest("video-input");
		workspace = fixture.workspace;
	});

	afterEach(() => endContainedSandboxTest(fixture));

	it.skipIf(!modernMedia)("probes, extracts a frame and builds a contact sheet from the verified handle", async () => {
		const clip = path.join(workspace, "clip.mp4");
		const made = Bun.spawnSync([
			"ffmpeg",
			"-v",
			"error",
			"-y",
			"-f",
			"lavfi",
			"-i",
			"testsrc=duration=2:size=64x48:rate=25",
			"-c:v",
			"mpeg4",
			clip,
		]);
		expect(made.exitCode).toBe(0);
		await withContainedFileAccess(containedToolSession(fixture), async () => {
			const meta = await probeVideo(clip);
			expect(meta.width).toBe(64);
			expect(meta.height).toBe(48);
			expect(meta.durationSec).toBeCloseTo(2, 0);
			const frame = await extractVideoFramePng(clip, { kind: "time", seconds: 1, raw: "1s" });
			expect(frame.data.length).toBeGreaterThan(0);
			const sheet = await buildVideoContactSheetPng(clip, meta);
			expect(sheet.thumbs).toBe(6);
		});
	});

	it("copies the file once for all runs of an operation on an ffmpeg before 6.0, and removes the copy", async () => {
		const fakeBin = path.join(path.dirname(workspace), "bin");
		const log = path.join(fakeBin, "inputs.log");
		fs.mkdirSync(fakeBin);
		fs.writeFileSync(log, "");
		// An ffmpeg 5.1 that logs its first input and writes a stand-in output.
		fs.writeFileSync(
			path.join(fakeBin, "ffmpeg"),
			[
				"#!/bin/sh",
				'if [ "$1" = "-version" ]; then echo "ffmpeg version 5.1.2"; exit 0; fi',
				'prev=""',
				'for a in "$@"; do',
				'  if [ "$prev" = "-i" ]; then echo "$a" >> "$(dirname "$0")/inputs.log"; break; fi',
				'  prev="$a"',
				"done",
				"for last; do :; done",
				'printf png > "$last"',
				"",
			].join("\n"),
			{ mode: 0o755 },
		);
		process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`;
		const clip = path.join(workspace, "clip.mp4");
		fs.writeFileSync(clip, "not really a video");
		const meta: VideoMetadata = {
			durationSec: 6,
			videoCodec: undefined,
			audioCodec: undefined,
			width: undefined,
			height: undefined,
			fps: undefined,
			formatName: undefined,
		};
		await withContainedFileAccess(containedToolSession(fixture), async () => {
			const sheet = await buildVideoContactSheetPng(clip, meta);
			expect(sheet.thumbs).toBe(6);
		});
		const copies = fs
			.readFileSync(log, "utf-8")
			.split("\n")
			.filter(line => path.basename(line) === "input.mp4");
		// One run per thumbnail, all over the same private copy of the file, which is gone afterwards.
		expect(copies).toHaveLength(6);
		expect(new Set(copies).size).toBe(1);
		expect(copies[0]).not.toBe(clip);
		expect(fs.existsSync(copies[0]!)).toBe(false);
	});
});
