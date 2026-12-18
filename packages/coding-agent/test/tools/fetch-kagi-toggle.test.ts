import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import * as imageResize from "@oh-my-pi/pi-coding-agent/utils/image-resize";
import * as scraperUtils from "@oh-my-pi/pi-coding-agent/web/scrapers/utils";
import { removeSyncWithRetries, Snowflake, spillIdOfFileName } from "@oh-my-pi/pi-utils";
import { artifactSession, resultText } from "../helpers/Ucodingagen5";
import { mockFetch } from "../helpers/fetch-mock";

const PNG_HEADER = new Uint8Array([137, 80, 78, 71]);

function page(body: string, contentType = "text/html"): Response {
	return new Response(body, { headers: { "content-type": contentType } });
}

function notFound(): Response {
	return new Response(null, { status: 404 });
}

function restoreKey(name: string, original: string | undefined): void {
	if (original === undefined) delete process.env[name];
	else process.env[name] = original;
}

describe("read tool URL handling", () => {
	let testDir: string;

	beforeEach(() => {
		testDir = path.join(os.tmpdir(), `fetch-kagi-toggle-${Snowflake.next()}`);
		fs.mkdirSync(testDir, { recursive: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		removeSyncWithRetries(testDir);
	});

	const createSession = (overrides: Record<string, unknown> = {}) =>
		artifactSession(testDir, { "fetch.enabled": true, ...overrides });

	it("resizes fetched images before emitting image content blocks", async () => {
		const session = createSession();
		session.fetch = mockFetch(() => new Response(PNG_HEADER, { headers: { "content-type": "image/png" } }));
		const resize = vi.spyOn(imageResize, "resizeImage").mockResolvedValue({
			buffer: new Uint8Array([1, 2, 3]),
			mimeType: "image/jpeg",
			originalWidth: 2000,
			originalHeight: 1000,
			width: 1000,
			height: 500,
			wasResized: true,
			get data() {
				return "cmVzaXplZA==";
			},
		});
		const convert = vi.spyOn(scraperUtils, "convertWithMarkit");

		const result = await new ReadTool(session).execute("fetch-image-resized", {
			path: "https://example.com/image.png",
		});
		const image = result.content.find(block => block.type === "image");

		expect(resize).toHaveBeenCalledTimes(1);
		expect(result.details?.method).toBe("image");
		expect(image?.mimeType).toBe("image/jpeg");
		expect(image?.data).toBe("cmVzaXplZA==");
		expect(resultText(result)).toContain("displayed at 1000x500");
		expect(convert).not.toHaveBeenCalled();
	});

	it.each([
		{ file: "image.svg", mime: "image/svg+xml", body: "<svg></svg>", text: "<svg></svg>" },
		{
			file: "foo.png:raw",
			mime: "text/html",
			body: "<html><body>not an image</body></html>",
			text: "not an image",
			method: "raw",
		},
		{
			file: "transient.png",
			mime: "image/png",
			body: "<html><body>temporary gateway page</body></html>",
			text: "temporary gateway page",
		},
		{
			file: "broken.png",
			mime: "image/png",
			body: PNG_HEADER,
			text: "bytes were not a valid image",
			method: "image-invalid",
		},
	])("keeps $file on the text path", async ({ file, mime, body, method, text }) => {
		const session = createSession();
		const fetch = vi.fn(() => new Response(body, { headers: { "content-type": mime } }));
		session.fetch = mockFetch(fetch);
		const convert = vi.spyOn(scraperUtils, "convertWithMarkit");
		const result = await new ReadTool(session).execute("fetch-image", { path: `https://example.com/${file}` });
		expect(result.content.find(block => block.type === "image")).toBeUndefined();
		expect(resultText(result)).toContain(text);
		if (method) expect(result.details?.method).toBe(method);
		if (method === "raw") expect(resultText(result)).toBe(body);
		if (mime === "image/svg+xml") expect(fetch).toHaveBeenCalledTimes(1);
		expect(convert).not.toHaveBeenCalled();
	});

	it("prefers rendered page content over site-wide llms.txt for deep pages", async () => {
		const session = createSession();
		const pageUrl = "https://bun.com/reference/bun/UnixSocketOptions";
		const requestedUrls: string[] = [];
		session.fetch = mockFetch(input => {
			const url = String(input);
			requestedUrls.push(url);
			if (url === pageUrl) {
				return page(
					`<html><body><main><h1>UnixSocketOptions</h1><p>${"Page-specific API docs. ".repeat(8)}</p></main></body></html>`,
				);
			}
			if (url === "https://bun.com/llms.txt") {
				return page(`# Bun\n\n${"Site-wide overview. ".repeat(12)}`, "text/plain");
			}
			return notFound();
		});

		const result = await new ReadTool(session).execute("fetch-deep-page", { path: pageUrl });

		expect(resultText(result)).toContain("Page-specific API docs");
		expect(requestedUrls).not.toContain("https://bun.com/.well-known/llms.txt");
		expect(requestedUrls).not.toContain("https://bun.com/llms.txt");
		expect(requestedUrls).not.toContain("https://bun.com/llms.md");
	});

	it("uses section-scoped llms.txt fallback without requesting the site-wide file", async () => {
		const session = createSession();
		const pageUrl = "https://example.com/docs/reference/widget";
		const requestedUrls: string[] = [];
		session.fetch = mockFetch(input => {
			const url = String(input);
			requestedUrls.push(url);
			if (url === pageUrl) {
				return page(
					`<html><body><main><h1>Widget</h1><p>${"Please enable JavaScript to view this page. ".repeat(6)}</p></main></body></html>`,
				);
			}
			if (url === "https://example.com/docs/reference/llms.txt") {
				return page(`# Example Docs\n\n${"Section-scoped fallback. ".repeat(10)}`, "text/plain");
			}
			if (url === "https://example.com/docs/llms.txt") {
				return page(`# Example\n\n${"Ancestor fallback. ".repeat(10)}`, "text/plain");
			}
			if (url === "https://example.com/llms.txt") {
				return page(`# Example\n\n${"Site-wide fallback. ".repeat(10)}`, "text/plain");
			}
			return notFound();
		});

		const result = await new ReadTool(session).execute("fetch-section-llms", { path: pageUrl });

		expect(result.details?.method).toBe("llms.txt");
		expect(result.details?.notes).toContain("Used llms.txt fallback: https://example.com/docs/reference/llms.txt");
		expect(resultText(result)).toContain("Section-scoped fallback");
		expect(requestedUrls).toContain("https://example.com/docs/reference/llms.txt");
		expect(requestedUrls).not.toContain("https://example.com/docs/llms.txt");
		expect(requestedUrls).not.toContain("https://example.com/.well-known/llms.txt");
		expect(requestedUrls).not.toContain("https://example.com/llms.txt");
		expect(requestedUrls).not.toContain("https://example.com/llms.md");
	});

	it("prefers Parallel output over local HTML when configured", async () => {
		const originalApiKey = process.env.PARALLEL_API_KEY;
		process.env.PARALLEL_API_KEY = "test-parallel-key";
		try {
			const session = createSession({ "providers.fetch": "parallel" });
			const pageUrl = "https://example.com/parallel-page";
			session.fetch = mockFetch(input => {
				if (String(input) === pageUrl) return page(`<main>${"Local parallel-page prose. ".repeat(8)}</main>`);
				if (String(input) !== "https://api.parallel.ai/v1/extract") return notFound();
				return Response.json({
					extract_id: "extract-fetch-1",
					results: [{ url: pageUrl, title: "Parallel Page", excerpts: ["Parallel-rendered content. ".repeat(8)] }],
					errors: [],
				});
			});

			const result = await new ReadTool(session).execute("fetch-parallel-html", { path: pageUrl });
			const text = resultText(result);

			expect(result.details?.method).toBe("parallel");
			expect(text).toContain("Parallel-rendered content");
			expect(text).not.toContain("Local parallel-page prose");
		} finally {
			restoreKey("PARALLEL_API_KEY", originalApiKey);
		}
	});

	it.each(["auto", "steel"])("reads YouTube through Parallel extract under providers.fetch %s", async provider => {
		const originalApiKey = process.env.PARALLEL_API_KEY;
		process.env.PARALLEL_API_KEY = "test-parallel-key";
		try {
			const session = createSession({ "providers.fetch": provider });
			const video = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
			session.fetch = mockFetch(input => {
				if (String(input) !== "https://api.parallel.ai/v1/extract") return notFound();
				return Response.json({
					extract_id: "extract-youtube-1",
					results: [{ url: video, title: "Video", excerpts: ["Parallel video summary. ".repeat(8)] }],
					errors: [],
				});
			});

			const result = await new ReadTool(session).execute("fetch-youtube-parallel", { path: video });

			expect(result.details?.method).toBe("parallel");
			expect(result.details?.notes).toContain("Used Parallel extract for YouTube");
			expect(resultText(result)).toContain("Parallel video summary");
		} finally {
			restoreKey("PARALLEL_API_KEY", originalApiKey);
		}
	});

	it.each([200, 503])("uses Firecrawl over local HTML after initial status %i", async initialStatus => {
		const originalApiKey = process.env.FIRECRAWL_API_KEY;
		process.env.FIRECRAWL_API_KEY = "test-firecrawl-key";
		try {
			const session = createSession({ "providers.fetch": "firecrawl" });
			const pageUrl = "https://example.com/firecrawl-page";
			const scrape = vi.fn((_input: string, init?: RequestInit) => {
				expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-firecrawl-key");
				expect(JSON.parse(String(init?.body))).toMatchObject({ url: pageUrl, formats: ["markdown"] });
				if (initialStatus === 503 && scrape.mock.calls.length === 1) {
					return Response.json({ error: "temporarily unavailable" }, { status: 503 });
				}
				return Response.json({
					success: true,
					data: {
						markdown: "Firecrawl-rendered content. ".repeat(8),
						metadata: { sourceURL: pageUrl, statusCode: 200 },
					},
				});
			});
			session.fetch = mockFetch((input, init) => {
				const url = String(input);
				if (url === pageUrl) return page(`<main>${"Local Firecrawl-page prose. ".repeat(8)}</main>`);
				return url === "https://api.firecrawl.dev/v2/scrape" ? scrape(url, init) : notFound();
			});
			const result = await new ReadTool(session).execute("fetch-firecrawl", { path: pageUrl });
			expect(result.details?.method).toBe("firecrawl");
			expect(resultText(result)).toContain("Firecrawl-rendered content");
			expect(resultText(result)).not.toContain("Local Firecrawl-page prose");
			expect(scrape).toHaveBeenCalledTimes(initialStatus === 503 ? 2 : 1);
		} finally {
			restoreKey("FIRECRAWL_API_KEY", originalApiKey);
		}
	});

	it("supports offset and limit selectors on URL reads", async () => {
		const session = createSession();
		session.fetch = mockFetch(() => page("Line 1\nLine 2\nLine 3\nLine 4", "text/plain"));

		const result = await new ReadTool(session).execute("fetch-offset-page", {
			path: "https://example.com/offset-test:2-3",
		});
		const text = resultText(result);

		expect(text).toContain("Line 2");
		expect(text).toContain("Line 3");
		expect(fs.readdirSync(path.join(testDir, "session")).some(file => spillIdOfFileName(file) !== undefined)).toBe(
			true,
		);
	});
});
