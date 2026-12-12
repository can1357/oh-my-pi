import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { executeReadUrl, fetchReadUrl, materializeReadUrlToFile } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { encodePcm16Wav } from "@oh-my-pi/pi-coding-agent/stt/wav";
import * as audioModule from "@oh-my-pi/pi-coding-agent/utils/audio";
import { probeAudio } from "@oh-my-pi/pi-coding-agent/utils/audio";
import { HttpSession } from "@oh-my-pi/pi-coding-agent/web/http-session";
import * as scraperUtils from "@oh-my-pi/pi-coding-agent/web/scrapers/utils";
import { $which, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { artifactSession, resultText as textOutput } from "../helpers/Ucodingagen5";
import { mockFetch } from "../helpers/fetch-mock";

function stubResponse(session: ToolSession, url: string, body: Uint8Array | string, contentType: string) {
	const request = vi.fn((input: string | URL | Request) =>
		String(input) === url
			? new Response(typeof body === "string" ? body : new Uint8Array(body), {
					headers: { "content-type": contentType },
				})
			: new Response(null, { status: 404 }),
	);
	session.fetch = mockFetch(request);
	return request;
}

async function createSqliteFixtureBytes(testDir: string): Promise<Uint8Array> {
	const dbPath = path.join(testDir, `url-fixture-${Snowflake.next()}.sqlite`);
	const db = new Database(dbPath);
	try {
		db.exec(`
			CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
			INSERT INTO notes (title) VALUES ('alpha'), ('beta');
		`);
	} finally {
		db.close();
	}
	return Bun.file(dbPath).bytes();
}

function createNotebookFixtureBytes(): Uint8Array {
	return Buffer.from(
		JSON.stringify({
			cells: [
				{ cell_type: "markdown", metadata: {}, source: ["# Remote notebook\n", "Rendered as editable cells"] },
				{ cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: ["answer = 42\n"] },
			],
			metadata: {},
			nbformat: 4,
			nbformat_minor: 5,
		}),
	);
}

function uniqueUrl(name: string, extension: string): string {
	return `https://example.com/${name}-${Snowflake.next()}${extension}`;
}

describe("read URL binary dispatch", () => {
	let testDir: string;
	let session: ToolSession;
	const read = (path: string) => new ReadTool(session).execute("read-url", { path });
	const octet = (url: string, body: Uint8Array | string) =>
		stubResponse(session, url, body, "application/octet-stream");

	beforeEach(() => {
		testDir = path.join(os.tmpdir(), `fetch-binary-dispatch-${Snowflake.next()}`);
		fs.mkdirSync(testDir, { recursive: true });
		session = artifactSession(testDir, { "fetch.enabled": true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		removeSyncWithRetries(testDir);
	});

	it("lists a remote zip instead of dumping decoded bytes", async () => {
		const zipBytes = await encodeArchive("zip", [
			["root.txt", "root file\n"],
			["nested/data.txt", "nested file\n"],
		]);
		const url = uniqueUrl("archive", ".zip");
		octet(url, zipBytes);

		const result = await read(url);
		const text = textOutput(result);

		expect(result.details?.method).toBe("archive");
		expect(text).toContain("Method: archive");
		expect(text).toContain("root.txt");
		expect(text).toContain("nested/");
		expect(text).not.toContain("PK\u0003\u0004");
		expect(text).not.toContain("�");
	});

	it("reads a member of a remote zip named after the archive URL", async () => {
		const zipBytes = await encodeArchive("zip", [
			["root.txt", "root file\n"],
			["nested/data.txt", "nested line one\nnested line two\n"],
		]);
		const url = uniqueUrl("archive", ".zip");
		const fetchBinary = vi.spyOn(scraperUtils, "fetchBinary").mockResolvedValue({
			ok: true,
			buffer: zipBytes,
			contentType: "application/zip",
		});

		const member = textOutput(await read(`${url}:nested/data.txt`));
		expect(member).toContain("nested line one");
		expect(fetchBinary.mock.calls[0]?.[0]).toBe(url);

		const listing = textOutput(await read(`${url}:nested/`));
		expect(listing).toContain("data.txt");
	});

	it("downloads a generic-MIME convertible document body only once", async () => {
		const url = uniqueUrl("report", ".pdf");
		const bytes = Buffer.from("%PDF-1.4 binary");
		const download = octet(url, bytes);
		const convert = vi
			.spyOn(scraperUtils, "convertWithMarkit")
			.mockResolvedValue({ content: "", ok: false, error: "offline" });

		const result = await read(url);

		expect(download).toHaveBeenCalledTimes(1);
		expect(convert).toHaveBeenCalledTimes(1);
		const [body, extension] = convert.mock.calls[0]!;
		expect(Buffer.from(body)).toEqual(bytes);
		expect(extension).toBe(".pdf");
		expect(textOutput(result)).toContain("markit conversion failed: offline");
	});

	it.each([
		["a PDF MIME type", "application/pdf", undefined],
		["PDF magic bytes", "application/octet-stream", undefined],
		["an RFC 2047 encoded filename", "application/octet-stream", 'attachment; filename="=?utf-8?Q?report.pdf?="'],
	])("converts an extensionless URL's PDF as .pdf, recognized by %s", async (_, contentType, disposition) => {
		const url = uniqueUrl("servlets/purl/report", "");
		const headers: Record<string, string> = { "content-type": contentType };
		if (disposition) headers["content-disposition"] = disposition;
		session.fetch = mockFetch(input =>
			String(input) === url
				? new Response(new Uint8Array(Buffer.from("%PDF-1.7 binary")), { headers })
				: new Response(null, { status: 404 }),
		);
		const convert = vi
			.spyOn(scraperUtils, "convertWithMarkit")
			.mockResolvedValue({ content: `converted text ${"x".repeat(60)}`, ok: true });

		const result = await read(url);

		expect(convert.mock.calls[0]?.[1]).toBe(".pdf");
		expect(textOutput(result)).toContain("converted text");
	});

	it("returns a metadata notice rather than parsing a truncated archive", async () => {
		const url = uniqueUrl("oversized", ".zip");
		octet(url, "");
		vi.spyOn(HttpSession.prototype, "request").mockResolvedValue({
			status: 200,
			url,
			headers: [{ name: "content-type", value: "application/octet-stream" }],
			body: Buffer.from("PK\u0003\u0004\u0000\u0001"),
			truncated: true,
		});

		const result = await read(url);
		const text = textOutput(result);

		expect(result.details?.method).toBe("binary");
		expect(text).toContain("was cut mid-stream; content is incomplete");
		expect(text).toContain("[Binary content: application/octet-stream");
		expect(text).not.toContain("PK\u0003\u0004");
	});

	it("renders a remote sqlite database through the sqlite reader", async () => {
		const sqliteBytes = await createSqliteFixtureBytes(testDir);
		const url = uniqueUrl("data", ".db");
		octet(url, sqliteBytes);

		const result = await read(url);
		const text = textOutput(result);

		expect(result.details?.method).toBe("sqlite");
		expect(text).toContain("Method: sqlite");
		expect(text).toContain("notes (2 rows)");
	});

	it("renders a remote notebook as editable cells", async () => {
		const notebookBytes = createNotebookFixtureBytes();
		const url = uniqueUrl("notebook", ".ipynb");
		octet(url, notebookBytes);

		const result = await read(url);
		const text = textOutput(result);

		expect(result.details?.method).toBe("notebook");
		expect(text).toContain("Method: notebook");
		expect(text).toContain("# %% [markdown] cell:0");
		expect(text).toContain("# %% [code] cell:1");
		expect(text).toContain("answer = 42");
	});

	it("returns a metadata notice for unrenderable binary bytes", async () => {
		const binaryBytes = new Uint8Array([0, 1, 2, 3, 255, 254, 253, 0, 7, 8]);
		const url = uniqueUrl("payload", ".bin");
		octet(url, binaryBytes);

		const result = await read(url);
		const text = textOutput(result);

		expect(result.details?.method).toBe("binary");
		expect(text).toContain("Method: binary");
		expect(text).toContain("[Binary content: application/octet-stream");
		expect(text).not.toContain("\u0000");
		expect(text).not.toContain("�");
	});

	it("leaves valid UTF-8 octet-stream payloads on the text path", async () => {
		const url = uniqueUrl("plain", ".txt");
		const download = octet(url, "plain UTF-8 text\nsecond line");

		const result = await read(url);
		const text = textOutput(result);

		expect(result.details?.method).not.toBe("binary");
		expect(text).toContain("plain UTF-8 text");
		expect(text).toContain("second line");
		expect(download).toHaveBeenCalledTimes(1);
	});

	it.each([
		["utf-8", "utf8", "ARTICLE_TITLE"],
		["utf-16le", "utf16le", "Северный чай"],
		["windows-1252", "latin1", "Café résumé"],
	] as const)("negotiates gzip on the first request and decodes HTML as %s", async (charset, encoding, title) => {
		const html = `<!doctype html><h1>${title}</h1>${"<p>Readable article paragraph.</p>".repeat(30)}`;
		const compressed = Bun.gzipSync(Buffer.from(html, encoding));
		let firstEncoding: string | undefined;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const encoding = request.headers.get("accept-encoding") ?? "";
				firstEncoding ??= encoding;
				const headers = encoding.includes("gzip")
					? { "content-type": `text/html; charset=${charset}`, "content-encoding": "gzip" }
					: { "content-type": "text/html" };
				return new Response(compressed, { headers });
			},
		});
		try {
			const result = await read(`${server.url}article`);
			expect(firstEncoding).toBe("gzip, deflate, br, zstd");
			expect(result.details?.method).not.toBe("binary");
			expect(textOutput(result)).toContain(title);
		} finally {
			server.stop(true);
		}
	});

	function geminiMediaModel() {
		return buildModel({
			id: "gemini-4-neon",
			name: "gemini-4-neon",
			api: "google-generative-ai",
			provider: "google",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
			reasoning: true,
			input: ["text", "image", "audio", "video"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
		});
	}

	const hasFfmpeg = Boolean($which("ffmpeg") && $which("ffprobe"));

	it.skipIf(!hasFfmpeg)(
		"downloads audio/x-wav bodies for audio-capable models and canonicalizes the inline MIME type",
		async () => {
			const wavBytes = encodePcm16Wav([new Int16Array(16_000)], 16_000);
			const url = uniqueUrl("tone", ".wav");
			stubResponse(session, url, wavBytes, "audio/x-wav");
			session.getActiveModel = geminiMediaModel;

			const fetched = await fetchReadUrl(session, { path: url });
			expect(fetched.details.method).toBe("audio");
			expect(fetched.media).toEqual({
				type: "audio",
				data: Buffer.from(wavBytes).toBase64(),
				mimeType: "audio/wav",
			});
		},
	);

	it.skipIf(!hasFfmpeg)(
		"downloads direct native video bodies as video_data and skips them on non-video models",
		async () => {
			const mp4Path = path.join(testDir, "clip.mp4");
			const source = ["-f", "lavfi", "-i", "testsrc=duration=1:size=64x48:rate=5"];
			Bun.spawnSync(["ffmpeg", "-loglevel", "error", ...source, "-pix_fmt", "yuv420p", mp4Path]);
			const mp4Bytes = await Bun.file(mp4Path).bytes();
			const url = uniqueUrl("clip", ".mp4");
			stubResponse(session, url, mp4Bytes, "video/mp4");
			session.getActiveModel = geminiMediaModel;

			const result = await executeReadUrl(session, { path: url });
			expect(result.details?.method).toBe("video");
			expect(result.content).toContainEqual({
				type: "video_data",
				data: Buffer.from(mp4Bytes).toBase64(),
				mimeType: "video/mp4",
				durationSeconds: 1,
				width: 64,
				height: 48,
				hasAudio: false,
			});

			let bodyCancelled = false;
			const nonVideoUrl = uniqueUrl("clip-skip", ".mp4");
			session.fetch = mockFetch(
				vi.fn((input: string | URL | Request) => {
					if (String(input) !== nonVideoUrl) return new Response(null, { status: 404 });
					const stream = new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(mp4Bytes);
						},
						cancel() {
							bodyCancelled = true;
						},
					});
					return new Response(stream, { headers: { "content-type": "video/mp4" } });
				}),
			);
			session.getActiveModel = () =>
				buildModel({
					id: "vision-only",
					name: "vision-only",
					api: "anthropic-messages",
					provider: "anthropic",
					baseUrl: "https://api.anthropic.com",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 16_384,
				});

			const skipped = await fetchReadUrl(session, { path: nonVideoUrl });
			expect(skipped.details.method).toBe("binary");
			expect(skipped.media).toBeUndefined();
			expect(bodyCancelled).toBe(true);
		},
	);

	it.each([
		["video/mp4", ".mp4"],
		["audio/mpeg", ".mp3"],
	])("does not attach a body labeled %s that holds none", async (mimeType, ext) => {
		const url = uniqueUrl("garbage", ext);
		stubResponse(session, url, Buffer.alloc(2048, "not media "), mimeType);
		session.getActiveModel = geminiMediaModel;
		const fetched = await fetchReadUrl(session, { path: url });
		expect(fetched.media).toBeUndefined();
		expect(fetched.details.method).toBe("binary");
		expect(fetched.details.notes?.join()).toContain("not attached");
	});

	it.skipIf(!hasFfmpeg)(
		"says fetched audio is too large, not unsupported, when it exceeds the model's limit",
		async () => {
			const url = uniqueUrl("long", ".wav");
			stubResponse(session, url, encodePcm16Wav([new Int16Array(16_000)], 16_000), "audio/wav");
			session.getActiveModel = geminiMediaModel;
			const target = audioModule.audioInputTargetForModel(geminiMediaModel());
			vi.spyOn(audioModule, "audioInputTargetForModel").mockReturnValue({ ...target, maxEncodedBytes: 64 });
			expect((await fetchReadUrl(session, { path: url })).details.method).toBe("audio-too-large");
		},
	);

	it("does not download audio or video for a search, which only reads text", async () => {
		const url = uniqueUrl("searched", ".mp4");
		let bodyCancelled = false;
		session.fetch = mockFetch(
			vi.fn(() => {
				const stream = new ReadableStream<Uint8Array>({
					start: controller => controller.enqueue(new Uint8Array([0, 0, 0, 24])),
					cancel: () => void (bodyCancelled = true),
				});
				return new Response(stream, { headers: { "content-type": "video/mp4" } });
			}),
		);
		session.getActiveModel = geminiMediaModel;
		const { details } = await materializeReadUrlToFile(session, { path: url });
		expect(details.method).toBe("binary");
		expect(bodyCancelled).toBe(true);
	});

	it.each(["video/x-matroska", "video/x-m4v", "video/ogg"])(
		"skips body downloads for unsupported video container %s even on video-capable models",
		async mimeType => {
			const ext = mimeType === "video/x-m4v" ? ".m4v" : mimeType === "video/ogg" ? ".ogv" : ".mkv";
			const url = uniqueUrl("movie", ext);
			let bodyCancelled = false;
			const request = vi.fn((input: string | URL | Request) => {
				if (String(input) !== url) return new Response(null, { status: 404 });
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]));
					},
					cancel() {
						bodyCancelled = true;
					},
				});
				return new Response(stream, { headers: { "content-type": mimeType } });
			});
			session.fetch = mockFetch(request);
			session.getActiveModel = geminiMediaModel;

			const fetched = await fetchReadUrl(session, { path: url });
			expect(fetched.details.method).toBe("binary");
			expect(fetched.media).toBeUndefined();
			expect(bodyCancelled).toBe(true);
			expect(fetched.content).toContain(`[Binary content: ${mimeType}, unknown size]`);
		},
	);

	it.skipIf(!$which("ffmpeg") || !$which("ffprobe"))(
		"transcodes fetched FLAC to a format OpenAI Responses accepts",
		async () => {
			const flacPath = path.join(testDir, "tone.flac");
			const encode = Bun.spawnSync([
				"ffmpeg",
				"-hide_banner",
				"-loglevel",
				"error",
				"-f",
				"lavfi",
				"-i",
				"sine=frequency=440:duration=1",
				"-c:a",
				"flac",
				flacPath,
			]);
			expect(encode.exitCode).toBe(0);
			const url = uniqueUrl("tone", ".flac");
			stubResponse(session, url, await Bun.file(flacPath).bytes(), "audio/flac");
			session.getActiveModel = () =>
				buildModel({
					id: "gpt-6.3-astra",
					name: "gpt-6.3-astra",
					api: "openai-responses",
					provider: "openai",
					baseUrl: "https://api.openai.com/v1",
					reasoning: true,
					input: ["text", "image", "audio"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1_000_000,
					maxTokens: 65_536,
				});

			const fetched = await fetchReadUrl(session, { path: url });
			expect(fetched.details.method).toBe("audio");
			expect(fetched.media).toMatchObject({ type: "audio", mimeType: "audio/mp4" });
			const transcodedPath = path.join(testDir, "tone.m4a");
			await Bun.write(transcodedPath, Buffer.from(fetched.media!.data, "base64"));
			expect((await probeAudio(transcodedPath)).durationSec).toBeCloseTo(1, 0);
		},
	);
});
