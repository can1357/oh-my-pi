import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $which } from "@oh-my-pi/pi-utils/which";
import { browserHost, disposeBrowsers, valueOf } from "../helpers/Ucodingagen6";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const FFMPEG_AVAILABLE = Boolean($which("ffmpeg") && $which("ffprobe"));
const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-recording-"));
const { invoke, call: callTab } = browserHost(root);

interface ProbeResult {
	streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number; avg_frame_rate?: string }[];
	format?: { duration?: string };
}

interface StopResult {
	path: string;
	durationMs: number;
	frames: number;
	bytes: number;
	contactSheet?: string;
}

const call = (method: string, ...args: unknown[]) =>
	invoke({ action: "call", name: "recording", chain: [{ method, args }] });
const value = <T>(method: string, ...args: unknown[]) => callTab<T>("recording", method, ...args);
const wait = (ms: number) => invoke({ action: "run", name: "recording", code: `await wait(${ms}); return true` });

async function probeVideo(
	filePath: string,
): Promise<{ video?: NonNullable<ProbeResult["streams"]>[number]; duration: number }> {
	const child = Bun.spawn(
		[
			$which("ffprobe")!,
			"-v",
			"error",
			"-show_entries",
			"format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate",
			"-of",
			"json",
			filePath,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new Error(`ffprobe failed: ${stderr}`);
	const probe = JSON.parse(stdout) as ProbeResult;
	return {
		video: probe.streams?.find(stream => stream.codec_type === "video"),
		duration: Number.parseFloat(probe.format?.duration ?? "0"),
	};
}

// A CSS animation repaints every frame without DOM mutations, so look-settling (ariaSnapshot) is not held for its 3 s bound.
const html = `<!doctype html><html><head><style>
html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; }
body { animation: hue 1s linear infinite; }
@keyframes hue { 0% { background: #f88; } 33% { background: #8f8; } 66% { background: #88f; } 100% { background: #f88; } }
</style></head><body></body></html>`;

afterAll(async () => {
	await disposeBrowsers();
	await fs.rm(root, { recursive: true, force: true });
});

describe.skipIf(!CHROMIUM_AVAILABLE || !FFMPEG_AVAILABLE)("browser video recording", () => {
	it("records cursor-aware WebM and MP4 video, emits a changed-frame contact sheet, and names inactive-stop errors", async () => {
		await invoke({
			action: "open",
			name: "recording",
			url: `data:text/html,${encodeURIComponent(html)}`,
			viewport: { width: 480, height: 320 },
		});
		try {
			const started = await value<{ path: string; fps: number }>("recordStart", "capture.webm", {
				fps: 10,
				cursor: true,
				contactSheet: true,
				contactSheetThreshold: 0.02,
			});
			expect(started).toEqual({ path: path.join(root, "capture.webm"), fps: 10 });
			expect(await value("recording")).toMatchObject({ active: true, path: started.path, fps: 10 });

			const moved = await invoke({
				action: "run",
				name: "recording",
				code: `await page.mouse.move(121, 87);
await page.mouse.down();
await page.mouse.up();
await wait(650);
const root = await page.$('#__omp_recording_cursor__');
if (!root) return { overlay: false };
const transform = await root.evaluate(el => el.shadowRoot?.querySelector('.pointer')?.style.transform ?? '');
return { overlay: true, transform };`,
			});
			expect(valueOf(moved)).toEqual({ overlay: true, transform: "translate(121px, 87px)" });
			expect(await value<string>("ariaSnapshot")).not.toContain("OMP recording cursor overlay");

			const stoppedCall = await call("recordStop");
			const stopped = valueOf<StopResult>(stoppedCall);
			expect(stopped).toMatchObject({ path: started.path, contactSheet: `${started.path}.contact.png` });
			expect(stopped.durationMs).toBeGreaterThanOrEqual(500);
			expect(stopped.frames).toBeGreaterThan(1);
			expect(stopped.bytes).toBeGreaterThan(0);
			expect(stoppedCall.content.some(block => block.type === "image")).toBe(true);
			expect(await value("evaluate", "document.getElementById('__omp_recording_cursor__') === null")).toBe(true);

			const webm = await probeVideo(stopped.path);
			expect(["vp9", "vp8"]).toContain(webm.video?.codec_name ?? "");
			expect(webm.duration).toBeGreaterThanOrEqual(0.5);
			expect(webm.video?.avg_frame_rate).toBe("10/1");

			const contact = await new Bun.Image(await fs.readFile(stopped.contactSheet!)).metadata();
			expect(contact.format).toBe("png");
			expect(contact.width % 320).toBe(0);
			expect(contact.height % 214).toBe(0);
			const columns = contact.width / 320;
			const rows = contact.height / 214;
			expect(columns).toBeGreaterThanOrEqual(1);
			expect(columns).toBeLessThanOrEqual(3);
			expect(rows).toBeGreaterThanOrEqual(1);
			expect(columns * rows).toBeLessThanOrEqual(12);

			const inactive = await call("recordStop").catch((error: unknown) => error);
			expect(inactive).toBeInstanceOf(Error);
			expect((inactive as Error).name).toBe("BrowserRecordingError");
			expect((inactive as Error).message).toContain("requires an active recording");

			const mp4Start = await value<{ path: string }>("recordStart", "capture.mp4", { fps: 10 });
			await wait(650);
			const mp4Stop = await value<StopResult>("recordStop");
			expect(mp4Stop.path).toBe(mp4Start.path);
			const mp4 = await probeVideo(mp4Stop.path);
			expect(mp4.video?.codec_name).toBe("h264");
			expect(mp4.duration).toBeGreaterThanOrEqual(0.5);
			expect(mp4.video?.width && mp4.video.width % 2).toBe(0);
			expect(mp4.video?.height && mp4.video.height % 2).toBe(0);

			const restartSource = await value<{ path: string }>("recordStart", "restart-source.webm", { fps: 5 });
			await wait(600);
			const restartTarget = await value<{ path: string; fps: number }>("recordRestart", "close-finalized.webm", {
				fps: 5,
			});
			expect(restartTarget).toEqual({ path: path.join(root, "close-finalized.webm"), fps: 5 });
			expect((await probeVideo(restartSource.path)).duration).toBeGreaterThanOrEqual(0.4);
			expect(await value("recording")).toMatchObject({ active: true, path: restartTarget.path, fps: 5 });
			await wait(600);
			await invoke({ action: "close", name: "recording" });
			expect((await probeVideo(restartTarget.path)).duration).toBeGreaterThanOrEqual(0.4);
		} finally {
			await invoke({ action: "close", name: "recording", kill: true }).catch(() => undefined);
		}
	}, 45_000);
});
