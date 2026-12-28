/**
 * Video reads through system ffmpeg: a bare read returns a contact-sheet
 * preview grid plus a metadata text block, while `:frame` / `:timestamp`
 * selectors extract a single frame. Requires ffmpeg + ffprobe on PATH.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { $which, removeWithRetries } from "@oh-my-pi/pi-utils";

const hasFfmpeg = Boolean($which("ffmpeg") && $which("ffprobe"));

function makeSession(testDir: string, textOnlyModel = false): ToolSession {
	const sessionFile = path.join(testDir, "session.jsonl");
	const model = createMockModel({ id: textOnlyModel ? "text-only" : "vision" });
	if (!textOnlyModel) model.input.push("image");
	return {
		cwd: testDir,
		hasUI: false,
		getSessionFile: () => sessionFile,
		getArtifactsDir: () => sessionFile.slice(0, -6),
		getSessionSpawns: () => null,
		getActiveModel: () => model,
		settings: Settings.isolated({ "images.noAutoResize": true }),
	} as unknown as ToolSession;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap(c => (c.type === "text" ? [c.text ?? ""] : [])).join("\n");
}

const hasImage = (result: { content: Array<{ type: string }> }) => result.content.some(c => c.type === "image");
const errorOf = (promise: Promise<unknown>) =>
	promise.then(
		() => "",
		(error: unknown) => String(error),
	);

/** Runs ffmpeg with `args` (space-separated), returning its stdout. */
async function ffmpeg(args: string): Promise<Buffer> {
	const child = Bun.spawn(["ffmpeg", "-hide_banner", "-loglevel", "error", ...args.split(" ")], { stdout: "pipe" });
	const [stdout, exit] = await Promise.all([new Response(child.stdout).arrayBuffer(), child.exited]);
	expect(exit).toBe(0);
	return Buffer.from(stdout);
}

describe.skipIf(!hasFfmpeg)("read video", () => {
	let testDir: string;
	let clipPath: string;
	let tool: ReadTool;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-video-"));
		clipPath = path.join(testDir, "clip.mp4");
		await ffmpeg(`-y -f lavfi -i testsrc=duration=12:size=320x240:rate=30 -pix_fmt yuv420p -c:v libx264 ${clipPath}`);
		tool = new ReadTool(makeSession(testDir));
	});

	afterEach(async () => {
		await removeWithRetries(testDir);
	});

	it("returns a preview grid tiling every extracted frame plus metadata for a bare read", async () => {
		// A live, non-aborted signal must not stop the preview from finishing.
		const result = await tool.execute("call", { path: clipPath }, new AbortController().signal);
		const text = textOf(result);
		for (const part of ["Video preview grid", "320x240", "h264", "FPS"]) expect(text).toContain(part);
		const image = result.content.find(c => c.type === "image");
		if (image?.type !== "image") throw new Error("expected a preview image");
		expect(image.mimeType).toBe("image/png");
		const sheetPath = path.join(testDir, "sheet.png");
		await Bun.write(sheetPath, Buffer.from(image.data, "base64"));
		// The second cell of the top row must hold a real frame, not tile padding: feeding still inputs straight to
		// `tile` fills only the first cell and leaves the rest black.
		const pixels = await ffmpeg(
			`-i ${sheetPath} -vf crop=320:240:320:0 -frames:v 1 -f rawvideo -pix_fmt gray pipe:1`,
		);
		expect(pixels.length).toBe(320 * 240);
		expect(pixels.reduce((sum, pixel) => sum + pixel, 0) / pixels.length).toBeGreaterThan(5);
	});

	/** The preview grid `read` returns for `target`, with a reader for one tile's grayscale pixels: a 320x240 frame over its time. */
	async function readGrid(target: string) {
		const result = await tool.execute("call", { path: target });
		const image = result.content.find(c => c.type === "image");
		if (image?.type !== "image") throw new Error("expected a preview image");
		const sheet = path.join(testDir, `sheet-${Bun.hash(target)}`);
		await Bun.write(sheet, Buffer.from(image.data, "base64"));
		const tile = (x: number, y: number) =>
			ffmpeg(`-i ${sheet} -vf crop=320:270:${x * 320}:${y * 270} -frames:v 1 -f rawvideo -pix_fmt gray pipe:1`);
		return { text: textOf(result), tile };
	}

	it("stamps each frame of a clip with its time in the whole video", async () => {
		const black = path.join(testDir, "black.mp4");
		await ffmpeg(`-y -f lavfi -i color=black:duration=18:size=320x240:rate=10 -pix_fmt yuv420p ${black}`);
		const [start, later] = [await readGrid(`${black}:0-12`), await readGrid(`${black}:6-18`)];

		// Frames are a second apart, so 6.5 s is tile 7 of the first clip and tile 1 of the second.
		expect(await later.tile(0, 0)).toEqual(await start.tile(0, 2));
		expect(await later.tile(0, 0)).not.toEqual(await start.tile(0, 0));
	});

	it("shows the picture on screen, stamped with when it appeared, when a recording holds still", async () => {
		// Brightness follows the time a frame was drawn. `held` draws nothing from 1 s to 9 s or from 10 s to 20 s.
		const ramp = "-y -f lavfi -i color=black:duration=24:size=320x240:rate=10 -vf format=gray,geq=lum=10*T";
		const encode = "-fps_mode passthrough -c:v libx264 -qp 0 -pix_fmt gray";
		const steady = path.join(testDir, "steady.mp4");
		const held = path.join(testDir, "held.mp4");
		await ffmpeg(`${ramp} ${encode} ${steady}`);
		await ffmpeg(`${ramp},select='eq(n,0)+eq(n,10)+eq(n,90)+eq(n,100)+gte(n,200)' ${encode} ${held}`);

		// `steady` is sampled at 1 s, 3 s, 5 s, 7 s, 9 s and so on.
		const expected = await readGrid(steady);
		const whole = await readGrid(held);
		expect(whole.text).toContain("(5 frames, 3x2)");
		expect(await whole.tile(0, 0)).toEqual(await expected.tile(0, 0));
		expect(await whole.tile(1, 0)).toEqual(await expected.tile(1, 1));

		// The clip starts while the picture from 1 s is still up, and ends before the one from 20 s.
		const clip = await readGrid(`${held}:2-18`);
		expect(clip.text).toContain("(3 frames, 3x1)");
		expect((await clip.tile(0, 0))[0]).toBe((await expected.tile(0, 0))[0]!);
		expect(await clip.tile(1, 0)).toEqual(await expected.tile(1, 1));
	});

	it("fits the grid to portrait videos and to clips with few frames", async () => {
		const portrait = path.join(testDir, "portrait.mp4");
		await ffmpeg(`-y -f lavfi -i testsrc=duration=2:size=720x1280:rate=10 -pix_fmt yuv420p ${portrait}`);
		expect((await readGrid(portrait)).text).toContain("(12 frames, 4x3)");

		const brief = path.join(testDir, "brief.mp4");
		await ffmpeg(`-y -f lavfi -i testsrc=duration=0.2:size=320x240:rate=10 -pix_fmt yuv420p ${brief}`);
		expect((await readGrid(brief)).text).toContain("(2 frames, 2x1)");
	});

	it("extracts a single frame for a timestamp, a bare frame index, or a unique workspace suffix", async () => {
		const timestamp = await tool.execute("call", { path: `${clipPath}:0:05` });
		expect(textOf(timestamp)).toContain("Video frame");
		expect(textOf(timestamp)).toContain("320x240");
		expect(hasImage(timestamp)).toBe(true);

		const frame = await tool.execute("call", { path: `${clipPath}:100` });
		expect(textOf(frame)).toContain("frame 100");
		expect(hasImage(frame)).toBe(true);

		await fs.mkdir(path.join(testDir, "assets"));
		await fs.copyFile(clipPath, path.join(testDir, "assets", "nested-clip.mp4"));
		const suffixed = await tool.execute("call", { path: "nested-clip.mp4:2s" });
		expect(textOf(suffixed)).toContain("Video frame");
		expect(textOf(suffixed)).toContain("via suffix match");
		expect(hasImage(suffixed)).toBe(true);
	});

	it("rejects open-ended ranges with a video-specific hint, and image questions", async () => {
		expect(await errorOf(tool.execute("call", { path: `${clipPath}:50-` }))).toContain(":<frame>");
		expect(await errorOf(tool.execute("call", { path: `${clipPath}?q=Describe this video` }))).toContain(
			"The ?q= selector only supports images",
		);
	});

	it("returns metadata without pixels for text-only models", async () => {
		const result = await new ReadTool(makeSession(testDir, true)).execute("call", { path: clipPath });
		expect(textOf(result)).toContain("320x240");
		expect(hasImage(result)).toBe(false);
	});
});

// Routing errors surface before any ffmpeg/ffprobe call, so these run everywhere.
describe("read video target routing", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-video-routing-"));
	});

	afterEach(async () => {
		await removeWithRetries(testDir);
	});

	it("names the video path, not a colon-mangled one, when a timestamp target is missing or not a video", async () => {
		const tool = new ReadTool(makeSession(testDir));
		const missing = await errorOf(tool.execute("call", { path: "missing.mp4:01:23" }));
		expect(missing).toContain("missing.mp4");
		expect(missing).not.toContain("missing.mp4:01");

		await Bun.write(path.join(testDir, "assets", "nested-clip.mp4"), "not a video");
		const notVideo = await errorOf(tool.execute("call", { path: "nested-clip.mp4:2s" }));
		expect(notVideo).not.toContain(":2s");
		expect(notVideo).toMatch(/ffprobe|nested-clip\.mp4/);
	});
});
