/**
 * Video reads through system ffmpeg: a bare read returns a contact-sheet
 * preview grid plus a metadata text block, while `:frame` / `:timestamp`
 * selectors extract a single frame. Requires ffmpeg + ffprobe on PATH.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, completeSimple, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { $which, removeWithRetries } from "@oh-my-pi/pi-utils";
import * as videoModule from "@oh-my-pi/pi-coding-agent/utils/video";
import { asGlobalFetch } from "../helpers/fetch-mock";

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

const geminiOnVertex: Model<Api> = buildModel({
	id: "gemini-3.8-flash",
	name: "Gemini 3.8 Flash",
	api: "google-vertex",
	provider: "google-vertex",
	baseUrl: "https://aiplatform.googleapis.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
});

/** A session whose only reachable model is a Gemini SKU on Vertex AI. */
function makeQuestionSession(testDir: string): ToolSession {
	return {
		...makeSession(testDir),
		modelRegistry: {
			getAvailable: () => [geminiOnVertex],
			getAvailableForProviders: (providers: Set<string>) =>
				providers.has(geminiOnVertex.provider) ? [geminiOnVertex] : [],
			resolver: () => async () => "test-key",
		} as unknown as NonNullable<ToolSession["modelRegistry"]>,
	} as ToolSession;
}

/** A `completeSimple` stand-in that runs `onPayload` on a generateContent payload and records what it carried. */
function recordingCompletion(answer: string) {
	const calls: { parts: unknown[]; context: { messages: { content: unknown }[] } }[] = [];
	const fn = (async (
		model: Model<Api>,
		context: { messages: { content: unknown }[] },
		options: Record<string, unknown>,
	) => {
		const payload = { contents: [{ role: "user", parts: [{ text: "question" }] as unknown[] }] };
		await (options.onPayload as ((payload: unknown, model: Model<Api>) => unknown) | undefined)?.(payload, model);
		calls.push({ parts: payload.contents[0]!.parts, context });
		return {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
			content: [{ type: "text", text: answer }],
		};
	}) as unknown as typeof completeSimple;
	return { calls, fn };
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

	it("rejects line ranges with a video-specific hint, and clip ranges without a question", async () => {
		expect(await errorOf(tool.execute("call", { path: `${clipPath}:50-200` }))).toContain(":<frame>");
		expect(await errorOf(tool.execute("call", { path: `${clipPath}:2s-5s` }))).toContain("bounds a video question");
	});

	it("answers ?q= on a clip range with the video itself attached inline", async () => {
		const stub = recordingCompletion("A color test pattern with a moving counter.");
		const result = await new ReadTool(makeQuestionSession(testDir), stub.fn).execute("call", {
			path: `${clipPath}:2s-5s?q=What is shown?`,
		});
		expect(textOf(result)).toBe("A color test pattern with a moving counter.");
		expect(hasImage(result)).toBe(false);
		const [video, question] = stub.calls[0]!.parts as [{ inlineData: { mimeType: string; data: string } }, unknown];
		expect(video.inlineData.mimeType).toBe("video/mp4");
		// The 3 s cut is re-encoded at 1 fps; its duration proves the clip, not the 12 s file, was sent.
		const cut = path.join(testDir, "sent.mp4");
		await Bun.write(cut, Buffer.from(video.inlineData.data, "base64"));
		const probe = Bun.spawnSync([
			"ffprobe",
			"-v",
			"error",
			"-show_entries",
			"format=duration",
			"-of",
			"csv=p=0",
			cut,
		]);
		expect(Number(probe.stdout.toString().trim())).toBeLessThan(4);
		expect(question).toEqual({ text: "question" });
	});

	it("answers ?q= on a file:// URL instead of returning a preview", async () => {
		const stub = recordingCompletion("A color test pattern.");
		const result = await new ReadTool(makeQuestionSession(testDir), stub.fn).execute("call", {
			path: `${Bun.pathToFileURL(clipPath).href}:2s-5s?q=What is shown?`,
		});
		expect(textOf(result)).toBe("A color test pattern.");
		expect(stub.calls).toHaveLength(1);
	});

	it("answers ?q= on a clip range of a local:// video with only the clip attached", async () => {
		// The session's artifacts directory (`session.jsonl` without `.jsonl`) backs local://.
		const localRoot = path.join(testDir, "session", "local");
		await fs.mkdir(localRoot, { recursive: true });
		await fs.copyFile(clipPath, path.join(localRoot, "attached.mp4"));
		const stub = recordingCompletion("A color test pattern.");
		const result = await new ReadTool(makeQuestionSession(testDir), stub.fn).execute("call", {
			path: "local://attached.mp4:2s-5s?q=What is shown?",
		});
		expect(textOf(result)).toBe("A color test pattern.");
		const [video] = stub.calls[0]!.parts as [{ inlineData: { data: string } }];
		const cut = path.join(testDir, "sent.mp4");
		await Bun.write(cut, Buffer.from(video.inlineData.data, "base64"));
		const probe = Bun.spawnSync([
			"ffprobe",
			"-v",
			"error",
			"-show_entries",
			"format=duration",
			"-of",
			"csv=p=0",
			cut,
		]);
		expect(Number(probe.stdout.toString().trim())).toBeLessThan(4);
	});

	it("answers ?q= on a single timestamp as an image question about that frame", async () => {
		const stub = recordingCompletion("A test pattern frame.");
		const result = await new ReadTool(makeQuestionSession(testDir), stub.fn).execute("call", {
			path: `${clipPath}:0:05?q=What is shown?`,
		});
		expect(textOf(result)).toBe("A test pattern frame.");
		const content = stub.calls[0]!.context.messages[0]!.content as { type: string; mimeType?: string }[];
		expect(content.find(part => part.type === "image")?.mimeType).toBe("image/png");
	});

	it("ends a frame question with the timeout error when the frame extraction never finishes", async () => {
		const stub = recordingCompletion("never asked");
		// A frame decode that never finishes on its own; only the question's signal stops it.
		const extract = spyOn(videoModule, "extractVideoFramePng").mockImplementation((_path, _selector, signal) => {
			const { promise, reject } = Promise.withResolvers<never>();
			signal?.addEventListener("abort", () => reject(new videoModule.VideoError("Video operation aborted.")));
			return promise;
		});
		try {
			const session = {
				...makeQuestionSession(testDir),
				settings: Settings.isolated({ "images.noAutoResize": true, "read.videoQuestionTimeoutMs": 20 }),
			};
			const error = await new ReadTool(session, stub.fn)
				.execute("call", { path: `${clipPath}:0:05?q=What is shown?` })
				.catch((e: unknown) => String(e));
			expect(extract).toHaveBeenCalled();
			expect(error).toContain("Video question timed out");
			expect(stub.calls).toHaveLength(0);
		} finally {
			extract.mockRestore();
		}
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

	it("answers ?q= on a YouTube link with the video attached, without fetching the page", async () => {
		const stub = recordingCompletion("He talks about elephants' trunks.");
		const result = await new ReadTool(makeQuestionSession(testDir), stub.fn).execute("call", {
			path: "https://youtu.be/jNQXAC9IVRw?t=5&q=What does he say?",
		});
		expect(textOf(result)).toBe("He talks about elephants' trunks.");
		expect(stub.calls[0]!.parts[0]).toEqual({
			fileData: { fileUri: "https://www.youtube.com/watch?v=jNQXAC9IVRw", mimeType: "video/mp4" },
			videoMetadata: { startOffset: "5s" },
		});
	});

	it("answers ?q= on a scheme-less www. YouTube link as a video question", async () => {
		const stub = recordingCompletion("He talks about elephants' trunks.");
		const result = await new ReadTool(makeQuestionSession(testDir), stub.fn).execute("call", {
			path: "www.youtube.com/watch?v=jNQXAC9IVRw&q=What does he say?",
		});
		expect(textOf(result)).toBe("He talks about elephants' trunks.");
		expect(stub.calls[0]!.parts[0]).toEqual({
			fileData: { fileUri: "https://www.youtube.com/watch?v=jNQXAC9IVRw", mimeType: "video/mp4" },
		});
	});

	it("answers ?q= on a YouTube link with a collapsed scheme as a video question", async () => {
		const stub = recordingCompletion("He talks about elephants' trunks.");
		const result = await new ReadTool(makeQuestionSession(testDir), stub.fn).execute("call", {
			path: "https:/youtu.be/jNQXAC9IVRw?q=What does he say?",
		});
		expect(textOf(result)).toBe("He talks about elephants' trunks.");
		expect(stub.calls[0]!.parts[0]).toEqual({
			fileData: { fileUri: "https://www.youtube.com/watch?v=jNQXAC9IVRw", mimeType: "video/mp4" },
		});
	});

	it("answers a YouTube question whose text has a semicolon and an h:mm:ss timestamp", async () => {
		const stub = recordingCompletion("He compares the intro with the ending.");
		const result = await new ReadTool(makeQuestionSession(testDir), stub.fn).execute("call", {
			path: "https://youtu.be/jNQXAC9IVRw?q=Compare the intro; what happens at 1:23:45",
		});
		expect(textOf(result)).toBe("He compares the intro with the ending.");
		expect(stub.calls[0]!.parts[0]).toEqual({
			fileData: { fileUri: "https://www.youtube.com/watch?v=jNQXAC9IVRw", mimeType: "video/mp4" },
		});
		expect(JSON.stringify(stub.calls[0]!.context.messages[0]!.content)).toContain(
			"Compare the intro; what happens at 1:23:45",
		);
	});

	it("splits a ; list of video questions when a later question names an h:mm:ss timestamp", async () => {
		const stub = recordingCompletion("A short answer.");
		await new ReadTool(makeQuestionSession(testDir), stub.fn).execute("call", {
			path: "https://youtu.be/jNQXAC9IVRw?q=Summarize;https://youtu.be/dQw4w9WgXcQ?q=What happens at 1:23:45",
		});
		expect(stub.calls.map(call => call.parts[0])).toEqual([
			{ fileData: { fileUri: "https://www.youtube.com/watch?v=jNQXAC9IVRw", mimeType: "video/mp4" } },
			{ fileData: { fileUri: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", mimeType: "video/mp4" } },
		]);
		expect(stub.calls.map(call => JSON.stringify(call.context.messages[0]!.content))).toEqual([
			JSON.stringify("Summarize"),
			JSON.stringify("What happens at 1:23:45"),
		]);
	});

	it("splits a page-first ; list whose video question names an h:mm:ss timestamp", async () => {
		const pageUrls: string[] = [];
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(input => {
				pageUrls.push(input instanceof Request ? input.url : String(input));
				return new Response("<html><body><p>Example page</p></body></html>", {
					headers: { "content-type": "text/html" },
				});
			}),
		);
		try {
			const stub = recordingCompletion("A short answer.");
			await new ReadTool(makeQuestionSession(testDir), stub.fn).execute("call", {
				path: "https://example.com;https://youtu.be/jNQXAC9IVRw?q=What at 1:23:45",
			});
			expect(stub.calls.map(call => call.parts[0])).toEqual([
				{ fileData: { fileUri: "https://www.youtube.com/watch?v=jNQXAC9IVRw", mimeType: "video/mp4" } },
			]);
			expect(JSON.stringify(stub.calls[0]!.context.messages[0]!.content)).toBe(JSON.stringify("What at 1:23:45"));
			expect(pageUrls.some(url => url.startsWith("https://example.com"))).toBe(true);
		} finally {
			fetchSpy.mockRestore();
		}
	});

	it("refuses a YouTube question when URL reads are disabled", async () => {
		const stub = recordingCompletion("He talks about elephants' trunks.");
		const session = { ...makeQuestionSession(testDir), settings: Settings.isolated({ "fetch.enabled": false }) };
		const error = await errorOf(
			new ReadTool(session, stub.fn).execute("call", { path: "https://youtu.be/jNQXAC9IVRw?q=What does he say?" }),
		);
		expect(error).toContain("URL reads are disabled by settings.");
		expect(stub.calls).toHaveLength(0);
	});
});
