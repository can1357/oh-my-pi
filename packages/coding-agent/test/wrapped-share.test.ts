import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { WrappedReport } from "@oh-my-pi/omp-stats/shared-types";
import { buildWrappedCards } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/wrapped";
import * as atomicFile from "@oh-my-pi/pi-coding-agent/utils/atomic-file";
import { WRAPPED_SCENE_HEIGHT, WRAPPED_SCENE_WIDTH } from "@oh-my-pi/pi-coding-agent/wrapped/card-svg";
import { GifWriter } from "@oh-my-pi/pi-coding-agent/wrapped/gif";
import * as videoTools from "@oh-my-pi/pi-coding-agent/utils/video";
import {
	renderWrappedGif,
	saveWrappedShare,
	shareableReport,
	wrappedShareDir,
} from "@oh-my-pi/pi-coding-agent/wrapped/share";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";
import { casualReport, day, start } from "./helpers/wrapped-report";

/** A GIF's frames as composited palette indices, each with its delay (ms). */
interface DecodedGif {
	width: number;
	height: number;
	palette: Uint8Array;
	frames: { delayMs: number; indices: Uint8Array }[];
}

/** Variable-length LZW decode of GIF image data (`count` pixels). */
function lzwDecode(data: Uint8Array, minSize: number, count: number): Uint8Array {
	const out = new Uint8Array(count);
	const clear = 1 << minSize;
	const end = clear + 1;
	const prefix = new Int32Array(4096);
	const suffix = new Uint8Array(4096);
	const first = new Uint8Array(4096);
	const length = new Int32Array(4096);
	for (let i = 0; i < clear; i++) {
		suffix[i] = i;
		first[i] = i;
		length[i] = 1;
	}
	let size = minSize + 1;
	let next = end + 1;
	let prev = -1;
	let o = 0;
	let bit = 0;
	const put = (code: number) => {
		let c = code;
		for (let k = length[code]! - 1; k >= 0; k--) {
			out[o + k] = suffix[c]!;
			c = prefix[c]!;
		}
		o += length[code]!;
	};
	while (bit + size <= data.length * 8) {
		let code = 0;
		for (let i = 0; i < size; i++, bit++) code |= ((data[bit >> 3]! >> (bit & 7)) & 1) << i;
		if (code === clear) {
			size = minSize + 1;
			next = end + 1;
			prev = -1;
			continue;
		}
		if (code === end) break;
		if (prev === -1) {
			put(code);
			prev = code;
			continue;
		}
		const known = code < next;
		if (next < 4096) {
			prefix[next] = prev;
			suffix[next] = known ? first[code]! : first[prev]!;
			first[next] = first[prev]!;
			length[next] = length[prev]! + 1;
			next++;
			if (next === 1 << size && size < 12) size++;
		}
		put(code);
		prev = code;
	}
	expect(o).toBe(count);
	return out;
}

function decodeGif(bytes: Uint8Array): DecodedGif {
	expect(new TextDecoder().decode(bytes.subarray(0, 6))).toBe("GIF89a");
	const u16 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8);
	const width = u16(6);
	const height = u16(8);
	const tableSize = 2 << (bytes[10]! & 7);
	const palette = bytes.slice(13, 13 + tableSize * 3);
	let at = 13 + tableSize * 3;
	const canvas = new Uint8Array(width * height);
	const frames: DecodedGif["frames"] = [];
	let delayMs = 0;
	let transparent = -1;
	const blocks = () => {
		const parts: number[] = [];
		while (bytes[at] !== 0) {
			const n = bytes[at]!;
			parts.push(...bytes.subarray(at + 1, at + 1 + n));
			at += n + 1;
		}
		at++;
		return Uint8Array.from(parts);
	};
	for (;;) {
		const kind = bytes[at++];
		if (kind === 0x3b) break;
		if (kind === 0x21) {
			const label = bytes[at++];
			if (label === 0xf9) {
				const packed = bytes[at + 1]!;
				delayMs = u16(at + 2) * 10;
				transparent = packed & 1 ? bytes[at + 4]! : -1;
			}
			blocks();
			continue;
		}
		expect(kind).toBe(0x2c);
		const [left, top, w, h] = [u16(at), u16(at + 2), u16(at + 4), u16(at + 6)];
		at += 9;
		const minSize = bytes[at++]!;
		const indices = lzwDecode(blocks(), minSize, w * h);
		for (let y = 0; y < h; y++)
			for (let x = 0; x < w; x++) {
				const index = indices[y * w + x]!;
				if (index !== transparent) canvas[(top + y) * width + left + x] = index;
			}
		frames.push({ delayMs, indices: canvas.slice() });
	}
	return { width, height, palette, frames };
}

/** The RGB of each pixel of `frame`. */
function frameRgb(gif: DecodedGif, frame: number): number[] {
	return [...gif.frames[frame]!.indices].flatMap(i => [...gif.palette.subarray(i * 3, i * 3 + 3)]);
}

describe("GifWriter", () => {
	it("round-trips frames on the palette, storing changes only and merging repeats", () => {
		const width = 97;
		const height = 61;
		// Noise on the palette's levels: long enough to fill the LZW table and clear it.
		let seed = 7;
		const noise = new Uint8Array(width * height * 4).map((_, i) => {
			seed = (seed * 1103515245 + 12345) >>> 0;
			return i % 4 === 3 ? 255 : ((seed >>> 16) % 6) * 51;
		});
		const changed = noise.slice();
		for (let y = 20; y < 30; y++) for (let x = 40; x < 50; x++) changed.set([255, 0, 51, 255], (y * width + x) * 4);
		const gif = new GifWriter(width, height);
		gif.add(noise, 100);
		gif.add(changed, 50);
		gif.add(changed, 70);
		gif.add(noise, 30);
		const decoded = decodeGif(gif.finish());
		expect([decoded.width, decoded.height]).toEqual([width, height]);
		expect(decoded.frames.map(f => f.delayMs)).toEqual([100, 120, 30]);
		const rgb = (pixels: Uint8Array) => [...pixels].filter((_, i) => i % 4 !== 3);
		expect(frameRgb(decoded, 0)).toEqual(rgb(noise));
		expect(frameRgb(decoded, 1)).toEqual(rgb(changed));
		expect(frameRgb(decoded, 2)).toEqual(rgb(noise));
	});
});

/** `casualReport` with something private in every place the report carries the user's own words. */
function privateReport(): WrappedReport {
	const report = casualReport();
	report.voice.first = { at: start + 2 * day, text: "PRIVATE-FIRST-PROMPT" };
	report.agent.subagents = 9;
	report.agent.swarm = { size: 4, title: "PRIVATE-SWARM-TITLE", at: start + 3 * day };
	report.agent.marathon = {
		toolCalls: 400,
		title: "PRIVATE-MARATHON-TITLE",
		at: start + 4 * day,
		hours: 5,
		tokens: 0,
	};
	report.projects.milestones = [
		{ n: 1, at: start + 2 * day, text: "PRIVATE-FIRST-PROMPT" },
		{ n: 75, at: start + 30 * day, text: "PRIVATE-MILESTONE" },
	];
	report.projects.projects = 2;
	report.projects.top = [
		{ name: "private-repo-alpha", days: 5, prompts: 60 },
		{ name: "private-repo-beta", days: 2, prompts: 15 },
	];
	report.projects.titles = report.projects.titles.map((_, i) => (i < 4 ? `PRIVATE-TITLE-${i}` : null));
	report.projects.comeback = { project: "private-repo-gamma", from: "2026-01-03", to: "2026-02-01", days: 29 };
	report.agent.topTools = [
		{ name: "read", calls: 120 },
		{ name: "mcp__private-repo-delta_query", calls: 90 },
		{ name: "Bash", calls: 50 },
		{ name: "PRIVATE-EXTENSION-TOOL", calls: 40 },
	];
	return report;
}

const SECRETS = /PRIVATE|private-repo/;

describe("shareableReport", () => {
	it("keeps every card's shape but none of the user's prompts, session titles or project names", () => {
		const report = privateReport();
		const original = buildWrappedCards(report);
		for (const id of ["milestones", "army", "marathon", "project", "titles", "comeback", "top-tools"])
			expect(JSON.stringify(original.find(c => c.id === id))).toMatch(SECRETS);

		const shared = buildWrappedCards(shareableReport(report));
		expect(JSON.stringify(shared)).not.toMatch(SECRETS);
		expect(shared.map(c => c.id)).toEqual(original.map(c => c.id).filter(id => id !== "titles"));
		expect(shared.find(c => c.id === "project")!.unit).toBe("in Project A");
		expect(shared.find(c => c.id === "comeback")!.unit).toBe("away from Project C");
		expect(shareableReport(report).agent.topTools.map(t => t.name)).toEqual(["read", "Tool A", "Bash", "Tool B"]);
	});

	it("shows a model loaded from a path by its file name and leaves catalog models alone", () => {
		const report = privateReport();
		report.models.top = {
			model: "/Users/me/private-repo-alpha/llama-custom.gguf",
			prompts: 70,
			share: 1,
			met: "2026-01-03",
			shareSince: 1,
			daysSince: 5,
			daysWith: 5,
		};
		report.models.eras = [
			{ model: "C:\\private-repo-beta\\qwen.gguf", from: 1, to: 2, share: 0.25 },
			{ model: "private-repo-gamma/models/mistral.gguf", from: 3, to: 4, share: 0.25 },
			{ model: "file:///work/private-repo-delta/phi.gguf", from: 5, to: 6, share: 0.25 },
			{ model: "claude-opus-4-5", from: 7, to: 12, share: 0.25 },
		];
		const shared = shareableReport(report);
		expect(JSON.stringify(buildWrappedCards(shared))).not.toMatch(SECRETS);
		expect(shared.models.top!.model).toBe("llama-custom.gguf");
		expect(shared.models.eras.map(era => era.model)).toEqual([
			"qwen.gguf",
			"mistral.gguf",
			"phi.gguf",
			"claude-opus-4-5",
		]);
	});

	it("tells apart two projects with the same folder name and won't guess which one came back", () => {
		const report = privateReport();
		report.projects.top = [
			{ name: "app", days: 5, prompts: 60 },
			{ name: "app", days: 2, prompts: 15 },
			{ name: "site", days: 1, prompts: 5 },
		];
		report.projects.comeback = { project: "app", from: "2026-01-03", to: "2026-02-01", days: 29 };
		const shared = shareableReport(report).projects;
		expect(shared.top.map(p => p.name)).toEqual(["Project A", "Project B", "Project C"]);
		expect(shared.comeback!.project).toBe("one of your projects");
		report.projects.comeback = { ...report.projects.comeback, project: "site" };
		expect(shareableReport(report).projects.comeback!.project).toBe("Project C");
	});
});

describe("wrappedShareDir", () => {
	it("saves to Downloads when the home folder has one, else to the home folder itself", () => {
		using home = TempDir.createSync("omp-wrapped-home-");
		expect(wrappedShareDir(home.path())).toBe(home.path());
		fs.mkdirSync(path.join(home.path(), "Downloads"));
		expect(wrappedShareDir(home.path())).toBe(path.join(home.path(), "Downloads"));
	});
});

describe("saveWrappedShare", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("leaves the newest selection on disk when an earlier, longer save finishes last", async () => {
		using dir = TempDir.createSync("omp-wrapped-share-");
		const report = privateReport();
		const many = buildWrappedCards(shareableReport(report)).map(card => card.id);
		const longer = saveWrappedShare(report, many.slice(0, 2), "gif", dir.path());
		const newest = saveWrappedShare(report, ["hours"], "gif", dir.path());
		const [file] = await Promise.all([longer, newest]);
		const expected = await renderWrappedGif(
			buildWrappedCards(shareableReport(report)).filter(card => card.id === "hours"),
			report.year,
		);
		expect(Buffer.from(await Bun.file(file).arrayBuffer()).equals(expected)).toBe(true);
		expect(fs.readdirSync(dir.path())).toEqual([path.basename(file)]);
	});

	it("renders a burst of saves as the running one plus only the newest request", async () => {
		using dir = TempDir.createSync("omp-wrapped-share-");
		const report = privateReport();
		// Requests with no shareable card would fail if they ran; replaced by the newest, they settle with it.
		const burst = [
			saveWrappedShare(report, ["hours"], "gif", dir.path()),
			...Array.from({ length: 5 }, () => saveWrappedShare(report, [], "gif", dir.path())),
			saveWrappedShare(report, ["outro"], "gif", dir.path()),
		];
		const files = await Promise.all(burst);
		expect(new Set(files).size).toBe(1);
		const expected = await renderWrappedGif(
			buildWrappedCards(shareableReport(report)).filter(card => card.id === "outro"),
			report.year,
		);
		expect(Buffer.from(await Bun.file(files[0]!).arrayBuffer()).equals(expected)).toBe(true);
	});

	it("discards a timed-out encode and lets the next MP4 save proceed", async () => {
		using dir = TempDir.createSync("omp-wrapped-share-");
		const report = privateReport();
		const target = path.join(dir.path(), `omp-wrapped-${report.year}.mp4`);
		await Bun.write(target, "earlier");
		const deadline = new AbortController();
		vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
		vi.spyOn(videoTools, "findMediaBinary").mockReturnValue("ffmpeg");
		const encode = vi.spyOn(videoTools, "runFfmpeg");
		encode.mockImplementationOnce(async (args, signal) => {
			await Bun.write(args.at(-1)!, "partial");
			deadline.abort();
			signal?.throwIfAborted();
		});
		const failed = saveWrappedShare(report, ["hours"], "mp4", dir.path());
		expect(await rejectionOf(failed)).toMatchObject({ message: "FFmpeg timed out" });
		expect(await Bun.file(target).text()).toBe("earlier");
		expect(fs.readdirSync(dir.path())).toEqual([path.basename(target)]);

		encode.mockImplementationOnce(async args => {
			await Bun.write(args.at(-1)!, "complete");
		});
		await saveWrappedShare(report, ["hours"], "mp4", dir.path());
		expect(await Bun.file(target).text()).toBe("complete");
	});

	it("keeps what was at the path and leaves no staging file when publishing fails", async () => {
		using dir = TempDir.createSync("omp-wrapped-share-");
		const report = privateReport();
		const target = path.join(dir.path(), `omp-wrapped-${report.year}.gif`);
		await Bun.write(target, "earlier");
		vi.spyOn(atomicFile, "replaceFileAtomically").mockRejectedValue(new Error("publish failed"));
		expect(await rejectionOf(saveWrappedShare(report, ["hours"], "gif", dir.path()))).toBeInstanceOf(Error);
		expect(fs.readdirSync(dir.path())).toEqual([path.basename(target)]);
		expect(await Bun.file(target).text()).toBe("earlier");
	});
});

describe("renderWrappedGif", () => {
	it("animates the chosen cards into one looping GIF at the scene size", async () => {
		const cards = buildWrappedCards(shareableReport(privateReport())).filter(c => ["hours", "outro"].includes(c.id));
		const decoded = decodeGif(await renderWrappedGif(cards, 2026));
		expect([decoded.width, decoded.height]).toEqual([WRAPPED_SCENE_WIDTH, WRAPPED_SCENE_HEIGHT]);
		expect(decoded.frames.length).toBeGreaterThan(10);
		const total = decoded.frames.reduce((sum, f) => sum + f.delayMs, 0);
		expect(total).toBeGreaterThanOrEqual(6000);
	});
});

/** ffmpeg and ffprobe are on the PATH and ffmpeg can encode H.264 with libx264. */
function canEncodeVideo(): boolean {
	if (!Bun.which("ffmpeg") || !Bun.which("ffprobe")) return false;
	return /\blibx264\b/.test(Bun.spawnSync(["ffmpeg", "-hide_banner", "-encoders"]).stdout.toString());
}

describe.skipIf(!canEncodeVideo())("saveWrappedShare as a video", () => {
	it("saves the chosen cards as an H.264 MP4 at the scene size with the keygen tune under them", async () => {
		using dir = TempDir.createSync("omp-wrapped-share-");
		const file = await saveWrappedShare(privateReport(), ["hours", "outro"], "mp4", dir.path());
		expect(path.basename(file)).toBe("omp-wrapped-2026.mp4");
		expect(fs.readdirSync(dir.path())).toEqual([path.basename(file)]);
		const video = await videoTools.probeVideo(file);
		expect([video.videoCodec, video.audioCodec, video.width, video.height]).toEqual([
			"h264",
			"aac",
			WRAPPED_SCENE_WIDTH,
			WRAPPED_SCENE_HEIGHT,
		]);
		expect(video.durationSec).toBeCloseTo(7, 0);
		const levels = Bun.spawnSync([
			"ffmpeg",
			"-hide_banner",
			"-i",
			file,
			"-map",
			"0:a",
			"-af",
			"volumedetect",
			"-f",
			"null",
			"-",
		]);
		const peak = Number(/max_volume: (-?[\d.]+) dB/.exec(levels.stderr.toString())?.[1]);
		expect(peak).toBeGreaterThan(-20);
	}, 30_000);
});
