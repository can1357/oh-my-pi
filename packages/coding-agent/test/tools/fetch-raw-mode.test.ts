import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { materializeReadUrlToFile } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { HttpSession } from "@oh-my-pi/pi-coding-agent/web/http-session";
import { removeSyncWithRetries, Snowflake, spillFileName } from "@oh-my-pi/pi-utils";
import { mockFetch } from "../helpers/fetch-mock";

const ATOM = `<?xml version="1.0"?>\n<feed xmlns="http://www.w3.org/2005/Atom"><title>Sample</title><entry><title>One</title><id>1</id><updated>2024-01-01T00:00:00Z</updated><content>body</content></entry></feed>`;
const numbered = (prefix: string, count: number) =>
	Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join("\n");

let testDir: string;
const servers: Bun.Server<undefined>[] = [];

beforeEach(() => {
	testDir = path.join(os.tmpdir(), `fetch-raw-mode-${Snowflake.next()}`);
	fs.mkdirSync(testDir, { recursive: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const server of servers.splice(0)) server.stop(true);
	removeSyncWithRetries(testDir);
});

function makeSession(): ToolSession {
	const sessionFile = path.join(testDir, "session.jsonl");
	const artifactsDir = sessionFile.slice(0, -6);
	let nextArtifactId = 0;
	return {
		cwd: testDir,
		hasUI: false,
		getSessionFile: () => sessionFile,
		getArtifactsDir: () => artifactsDir,
		getSessionSpawns: () => null,
		allocateOutputArtifact: async () => {
			const id = String(nextArtifactId++);
			return { id, path: path.join(artifactsDir, `${id}.log`) };
		},
		settings: Settings.isolated({ "fetch.enabled": true }),
	};
}

/** A session whose fetches all answer `body`, plus the request spy. */
function stubbed(body: string, contentType: string) {
	const session = makeSession();
	const request = vi.fn(
		(_input: string | URL | Request, _init?: RequestInit) =>
			new Response(body, { headers: { "content-type": contentType } }),
	);
	session.fetch = mockFetch(request);
	return { session, request, read: reader(session) };
}

function reader(session: ToolSession) {
	const tool = new ReadTool(session);
	return async (target: string) => {
		const result = await tool.execute("call", { path: target });
		const text = result.content.flatMap(c => (c.type === "text" ? [c.text] : [])).join("\n");
		return { text, details: result.details };
	};
}

function serve(body: string, contentType: string): string {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: request =>
			new URL(request.url).pathname === "/redirect"
				? Response.redirect(new URL("/body", request.url).href)
				: new Response(body, { headers: { "content-type": contentType } }),
	});
	servers.push(server);
	return `http://127.0.0.1:${server.port}`;
}

describe("read URL with :raw selector (regression: JSON/feed parsers ignored raw flag)", () => {
	it("returns the atom feed body verbatim with :raw and renders it otherwise", async () => {
		const { read } = stubbed(ATOM, "application/atom+xml");
		const raw = await read("https://example.com/feed.xml:raw");
		expect(raw.details?.method).toBe("raw");
		expect(raw.text).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
		expect(raw.text).not.toContain("# Atom Feed");
		expect((await read("https://example.com/feed.xml")).details?.method).toBe("feed");
	});

	it("refetches the same URL on subsequent reads", async () => {
		const session = makeSession();
		let body = "v1";
		const request = vi.fn(() => new Response(body, { headers: { "content-type": "text/plain" } }));
		session.fetch = mockFetch(request);
		const read = reader(session);
		expect((await read("https://example.com/live.txt:raw")).text).toBe("v1");
		body = "v2";
		expect((await read("https://example.com/live.txt:raw")).text).toBe("v2");
		expect(request).toHaveBeenCalledTimes(2);
	});

	it("keeps body coordinates when the response adds a Notes header", async () => {
		const body = numbered("raw line", 20);
		const { read } = stubbed(body, "text/plain");
		vi.spyOn(HttpSession.prototype, "request").mockImplementation(async ({ url }) => ({
			status: 200,
			url,
			headers: [{ name: "content-type", value: "text/plain" }],
			body: Buffer.from(body),
			truncated: true,
		}));
		const { text, details } = await read("https://example.com/page.txt:12:raw");
		expect(text).toBe("raw line 12\n");
		expect(details?.totalLines).toBe(20);
	});
});

describe("raw URL response bytes", () => {
	it.each([
		["application/json", '{"ok":true}\n'],
		["text/plain", " \talpha\r\n\r\n\r\nomega\r\n "],
		["text/html", "<!doctype html>\n<html>\n\n\n<body>raw</body>\n</html>\n"],
	])("returns only the unnormalized %s response body", async (contentType, body) => {
		const origin = serve(body, contentType);
		const { text, details } = await reader(makeSession())(`${origin}/body:raw`);
		expect(text).toBe(body);
		expect(details).toMatchObject({
			url: `${origin}/body`,
			finalUrl: `${origin}/body`,
			contentType,
			method: "raw",
			notes: [],
		});
	});

	it("slices raw JSON body coordinates in either selector order without trimming the source", async () => {
		const body = '\n{\n  "ok": true\n}\n';
		const origin = serve(body, "application/json");
		const read = reader(makeSession());
		for (const selector of ["raw:2-4", "2-4:raw"]) {
			expect((await read(`${origin}/body:${selector}`)).text).toBe('{\n  "ok": true\n}\n');
		}
		expect((await read(`${origin}/body:raw:2-`)).text).toBe(body.slice(1));
	});

	it("keeps redirect metadata out of a raw JSON body and preserves the normal pretty-printed wrapper", async () => {
		const origin = serve('{"ok":true}\n', "application/json");
		const read = reader(makeSession());
		const raw = await read(`${origin}/redirect:raw`);
		expect(raw.text).toBe('{"ok":true}\n');
		expect(raw.details).toMatchObject({ url: `${origin}/redirect`, finalUrl: `${origin}/body` });
		expect((await read(`${origin}/redirect`)).text).toBe(
			`URL: ${origin}/body\nContent-Type: application/json\nMethod: json\n\n---\n\n{\n  "ok": true\n}`,
		);
	});

	it("keeps repeated raw JSON URL bodies parseable without suppressing the loop diagnostic", async () => {
		const origin = serve('{"ok":true}\n', "application/json");
		const read = reader(makeSession());
		for (let count = 1; count <= 4; count++) {
			const { text, details } = await read(`${origin}/body:raw`);
			expect(text).toBe('{"ok":true}\n');
			if (count >= 3) expect(details?.notes?.join("\n")).toContain(`identical output ${count} times`);
		}
	});

	it("stores raw artifacts and search materialization in the same body coordinates as URL ranges", async () => {
		const body = `${numbered("body", 320)}\n`;
		const origin = serve(body, "text/plain");
		const session = makeSession();
		const read = reader(session);
		const artifactId = (await read(`${origin}/body:raw`)).details?.meta?.truncation?.artifactId;
		const artifactPath = path.join(testDir, "session", spillFileName(artifactId!));
		expect(await Bun.file(artifactPath).text()).toBe(body);

		const materialized = await materializeReadUrlToFile(session, { path: `${origin}/body`, raw: true });
		expect(await Bun.file(materialized.path).text()).toBe(body);
		for (const target of [`${origin}/body`, artifactPath, materialized.path]) {
			expect((await read(`${target}:301-302:raw`)).text).toBe("body 301\nbody 302\n");
		}

		const normal = await read(`${origin}/body:12-12`);
		expect(normal.text).toBe(
			"body 11\nbody 12\nbody 13\nbody 14\nbody 15\n\n[305 more lines in URL output. Use :16- to continue]",
		);
		expect(normal.details?.displayContent?.startLine).toBe(11);
	});
});

describe("literal URL fallback for read selectors", () => {
	it.each(["125-220", "125-125", "125-", "125+2", "raw:125", "125:raw"])(
		"reports the bounds instead of fetching :%s as part of the URL",
		async selector => {
			const { read, request } = stubbed(numbered("line", 3), "text/plain");
			const url = "https://example.com/pull/42";
			const { text, details } = await read(`${url}:${selector}`);
			expect(text).toContain("Line 125 is beyond end of URL output (3 lines total)");
			expect(details?.finalUrl).toBe(url);
			expect(request).toHaveBeenCalledTimes(1);
		},
	);

	it("treats a single line supplied by a range argument as an explicit selector", async () => {
		const { session, request } = stubbed(numbered("line", 3), "text/plain");
		const params = { path: "https://example.com/pull/42", range: "125" };
		const { content } = await new ReadTool(session).execute("call", params);
		expect(content[0]).toMatchObject({ text: expect.stringContaining("Line 125 is beyond end of URL output") });
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("reports an empty 204 response for :1 even when the literal URL serves another page", async () => {
		const session = makeSession();
		const url = "https://example.com/doc";
		session.fetch = mockFetch(input =>
			String(input) === url ? new Response(null, { status: 204 }) : new Response("different page"),
		);
		const { text, details } = await reader(session)(`${url}:1`);
		expect(text).toContain("The URL output is empty.");
		expect(details?.finalUrl).toBe(url);
	});

	it("preserves a ranged read failure instead of returning the literal page", async () => {
		const { session, read, request } = stubbed("short page", "text/plain");
		// Only the ranged fetch needs an artifact; a literal retry would succeed.
		const error = new Error("Cannot allocate URL artifact");
		session.allocateOutputArtifact = () => Promise.reject(error);
		await expect(read("https://example.com/doc:2-4")).rejects.toBe(error);
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("still resolves a bare numeric suffix that belongs to a resource identifier", async () => {
		const url = `${serve("record", "text/plain")}/lookup?pid=diva2:2075459`;
		const { text, details } = await reader(makeSession())(url);
		expect(details?.finalUrl).toBe(url);
		expect(text).toContain("record");
	});
});

describe("read URL with multi-range selector (regression: was stuck on URL → 404)", () => {
	it("routes :A-B,C-D to the multi-range builder against the cached body", async () => {
		const { read, request } = stubbed(numbered("content", 40), "text/plain");
		const { text } = await read("https://example.com/file.txt:11-13,26-28");
		expect(text).toBe("content 11\ncontent 12\ncontent 13\n…\ncontent 26\ncontent 27\ncontent 28");
		// The URL itself stays clean — no range selector ever hits the network.
		expect(request).toHaveBeenCalledWith("https://example.com/file.txt", expect.anything());
	});
});

interface StubPage {
	content: string;
	contentType: string;
	truncated: boolean;
}
const page = (content: string, contentType: string, truncated: boolean): StubPage => ({
	content,
	contentType,
	truncated,
});
const PAGE_WITH_MD_ALTERNATE = `<html><head><link rel="alternate" type="text/markdown" href="/docs/page.md"></head><body>x</body></html>`;
const MD_ALTERNATE = `# Page\n\n${"markdown body ".repeat(20)}`;

describe("read URL beyond the inline preview (regression: tail past 500,000 chars was discarded)", () => {
	it("keeps the full response body reachable through tail selectors and the full-output artifact", async () => {
		const marker = "COMPLETE_TAIL_MARKER";
		const lines = Array.from({ length: 12_000 }, (_, i) => `+line-${i + 1} ${"x".repeat(80)}`);
		const { read } = stubbed(`${lines.join("\n")}\n${marker}\n`, "text/plain");

		const artifactId = (await read("https://example.com/big.diff")).details?.meta?.truncation?.artifactId;
		const artifact = fs.readdirSync(path.join(testDir, "session")).find(file => file.startsWith(`${artifactId}.`));
		expect(fs.readFileSync(path.join(testDir, "session", artifact!), "utf8")).toEndWith(marker);

		const tail = (await read("https://example.com/big.diff:-2")).text;
		expect(tail).toContain("+line-12000");
		expect(tail).toContain(marker);
	});

	it("shows the head of a first line over the byte budget instead of an empty body", async () => {
		const firstLine = `<!DOCTYPE html><html><head>${'<meta name="k" content="v"/>'.repeat(2_000)}`;
		const { read } = stubbed(`${firstLine}\n<body>tail</body></html>\n`, "text/html");
		const { text, details } = await read("https://example.com/minified.html:raw");
		expect(text.length).toBe(DEFAULT_MAX_BYTES);
		expect(firstLine.startsWith(text)).toBe(true);
		expect(details?.meta?.truncation).toMatchObject({
			partialLine: true,
			outputBytes: DEFAULT_MAX_BYTES,
			totalBytes: firstLine.length,
			artifactId: expect.any(String),
		});
	});

	it.each([
		{
			name: "a cut markdown alternate of a complete HTML page",
			url: "https://example.com/docs/page",
			pages: {
				"https://example.com/docs/page": page(PAGE_WITH_MD_ALTERNATE, "text/html", false),
				"https://example.com/docs/page.md": page(MD_ALTERNATE, "text/markdown", true),
			},
			method: "alternate-markdown",
			truncated: true,
		},
		{
			name: "a complete markdown alternate of a cut HTML page",
			url: "https://example.com/docs/page",
			pages: {
				"https://example.com/docs/page": page(PAGE_WITH_MD_ALTERNATE, "text/html", true),
				"https://example.com/docs/page.md": page(MD_ALTERNATE, "text/markdown", false),
			},
			method: "alternate-markdown",
			truncated: false,
		},
		{
			name: "a cut GitHub raw blob",
			url: "https://github.com/owner/repo/blob/main/data.txt",
			pages: {
				"https://raw.githubusercontent.com/owner/repo/main/data.txt": page("partial blob", "text/plain", true),
			},
			method: "github-raw",
			truncated: true,
		},
	])(
		"reports truncation of the response that supplied the content: $name",
		async ({ url, pages, method, truncated }) => {
			const session = makeSession();
			session.fetch = mockFetch(() => new Response(null, { status: 404 }));
			const byUrl: Record<string, StubPage | undefined> = pages;
			vi.spyOn(HttpSession.prototype, "request").mockImplementation(async ({ url }) => {
				const found = byUrl[url];
				return found
					? {
							status: 200,
							url,
							headers: [{ name: "content-type", value: found.contentType }],
							body: Buffer.from(found.content),
							truncated: found.truncated,
						}
					: { status: 404, url, headers: [] };
			});
			const { text, details } = await reader(session)(url);
			expect(details?.method).toBe(method);
			expect(text.includes("was cut mid-stream; content is incomplete")).toBe(truncated);
		},
	);
});
