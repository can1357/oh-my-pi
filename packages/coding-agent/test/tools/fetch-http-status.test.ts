import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import * as browseModule from "@oh-my-pi/pi-coding-agent/web/browse";
import { asGlobalFetch, mockFetch } from "../helpers/fetch-mock";
import { toolSession } from "../helpers/ucodingagen7";

function makeSession(fetch?: FetchImpl, fetchProvider: "auto" | "steel" = "auto"): ToolSession {
	const cwd = process.cwd();
	const artifactsDir = path.join(cwd, ".fetch-http-status-artifacts");
	return toolSession(cwd, {
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getArtifactsDir: () => artifactsDir,
		allocateOutputArtifact: async () => ({ id: "test", path: path.join(artifactsDir, `test.log`) }),
		settings: Settings.isolated({
			"fetch.enabled": true,
			"providers.webKeyless": true,
			"providers.fetch": fetchProvider,
		}),
		fetch,
	});
}

describe("read URL HTTP status without a body", () => {
	it("reports a bodyless 204 as a successful empty read, not a failed fetch", async () => {
		const transport = mockFetch(() => new Response(null, { status: 204, headers: { "content-type": "text/html" } }));
		const result = await new ReadTool(makeSession(transport)).execute("call", {
			path: "https://example.com/healthz",
		});
		const text = result.content.find(block => block.type === "text")?.text;

		expect(result.details?.method).not.toBe("failed");
		expect(text).toContain("HTTP 204 No Content");
		expect(text).not.toContain("Failed to fetch URL");
	});

	it("reports a bodyless 503 as a failed fetch", async () => {
		const transport = mockFetch(() => new Response(null, { status: 503 }));
		const result = await new ReadTool(makeSession(transport)).execute("call", {
			path: "https://example.com/healthz",
		});
		const text = result.content.find(block => block.type === "text")?.text;

		expect(result.details?.method).toBe("failed");
		expect(text).toContain("Failed to fetch URL (HTTP 503)");
	});
});

// Reddit answers a logged-out fetch of a post with this form, which a browser submits from script.
const REDDIT_CHALLENGE = `<!DOCTYPE html><html><head><title>Reddit</title></head><body>
<form hidden method="GET" action="/r/LocalLLaMA/comments/1j9qhvi/">
<input type="hidden" name="solution" /><input type="hidden" name="js_challenge" value="1"/>
</form></body></html>`;

const POST_MARKDOWN = `# Software 2.0\n\n${"Neural networks are not just another classifier; they change how software is written. ".repeat(4)}`;

describe("read URL answered by a bot wall", () => {
	const servers: Bun.Server<undefined>[] = [];
	afterEach(() => {
		for (const server of servers) server.stop(true);
		servers.length = 0;
	});

	async function read(wall: (request: Request) => Response, readerBody: string, raw?: true) {
		const server = Bun.serve({ port: 0, fetch: wall });
		servers.push(server);
		const remoteCalls: string[] = [];
		const origin = `http://127.0.0.1:${server.port}`;
		const transport = mockFetch((input, init) => {
			const url = String(input);
			if (new URL(url).origin === origin) return fetch(input, init);
			remoteCalls.push(url);
			return url.startsWith("https://r.jina.ai/")
				? new Response(readerBody)
				: new Response("unavailable", { status: 503 });
		});
		const result = await new ReadTool(makeSession(transport)).execute("call", {
			path: `${origin}/post${raw ? ":raw" : ""}`,
		});
		const text = result.content.find(block => block.type === "text")?.text ?? "";
		return {
			method: result.details?.method,
			finalUrl: result.details?.finalUrl,
			notes: result.details?.notes?.join("\n") ?? "",
			text,
			remoteCalls,
		};
	}

	// The post's old URL redirects to its canonical one, which serves the challenge.
	const challenge = (request: Request) =>
		new URL(request.url).pathname === "/post"
			? Response.redirect(new URL("/canonical", request.url).href, 301)
			: new Response(REDDIT_CHALLENGE, { headers: { "content-type": "text/html" } });

	it.each([
		{
			reader: "the post",
			body: `Title: Software 2.0\n\nMarkdown Content:\n${POST_MARKDOWN}`,
			method: "jina",
			note: "read through jina",
		},
		{
			reader: "its own block page",
			body: "Title: \n\nWarning: Target URL returned error 403: Forbidden\n\nMarkdown Content:\nYou've been blocked by network security.\n\nTo continue, log in to your Reddit account or use your developer token",
			method: "blocked",
			note: "JavaScript challenge, HTTP 200",
		},
		{
			reader: "the block page with no warning",
			body: "Title: Reddit\n\nMarkdown Content:\nYou've been blocked by network security.\n\nTo continue, log in to your Reddit account or use your developer token",
			method: "blocked",
			note: "JavaScript challenge, HTTP 200",
		},
		{
			// Over the 1024 characters the generic JavaScript-gate check looks at.
			reader: "a long JavaScript gate",
			body: `Title: Just a moment...\n\nMarkdown Content:\nJust a moment...\n\nTurn on JavaScript and cookies to continue\n\n${"www.reddit.com needs to review the security of your connection before proceeding. ".repeat(14)}`,
			method: "blocked",
			note: "JavaScript challenge, HTTP 200",
		},
	])("ends a 200 challenge read as $method when the remote reader gets $reader", async ({ body, method, note }) => {
		const result = await read(challenge, body);

		expect(result.method).toBe(method);
		expect(result.notes).toContain(note);
		if (method === "jina") {
			expect(result.text).toContain("Neural networks are not just another classifier");
			expect(result.finalUrl).toEndWith("/canonical");
			expect(result.remoteCalls.find(url => url.startsWith("https://r.jina.ai/"))).toEndWith("/canonical");
		} else {
			expect(result.text).not.toMatch(/blocked by network security|(Enable|Turn on) JavaScript/);
		}
	});

	it("returns the challenge body as fetched for :raw", async () => {
		const result = await read(challenge, `Markdown Content:\n${POST_MARKDOWN}`, true);

		expect(result.method).toBe("raw");
		expect(result.text).toContain('name="js_challenge"');
		expect(result.remoteCalls).toEqual([]);
	});

	it.each([
		"<input type=hidden name='js_challenge'>",
		'<input type="hidden" name = "js_challenge">',
		"<INPUT TYPE=hidden NAME=js_challenge>",
		'<input type="hidden" name="js&#95;challenge">',
	])("treats %s as a challenge form", async form => {
		const result = await read(
			() =>
				new Response(`<html><body><form>${form}</form></body></html>`, {
					headers: { "content-type": "text/html" },
				}),
			`Markdown Content:\n${POST_MARKDOWN}`,
		);

		expect(result.method).toBe("jina");
		expect(result.notes).toContain("JavaScript challenge, HTTP 200");
	});

	it("names the bot wall on a 403 challenge without sending the URL to a remote reader", async () => {
		const result = await read(
			() =>
				new Response("<html><head><title>Just a moment...</title></head><body></body></html>", {
					status: 403,
					headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
				}),
			`Markdown Content:\n${POST_MARKDOWN}`,
		);

		expect(result.method).toBe("failed");
		expect(result.notes).toContain("Blocked by bot protection (Cloudflare)");
		expect(result.notes).not.toContain("browser tool");
		expect(result.remoteCalls).toEqual([]);
	});

	it("reads an article that quotes challenge markers in its text", async () => {
		const article = `<html><head><title>Detecting bot walls</title></head><body><article><h1>Detecting bot walls</h1>
<p>${"A challenge page carries markers that a scraper can recognise before it renders anything. ".repeat(4)}</p>
<div data-example='> <input type="hidden" name="js_challenge">'></div>
<pre>window._cf_chl_opt={cType:'managed'}; &lt;input type="hidden" name="js_challenge"&gt; id="px-captcha" geo.captcha-delivery.com</pre>
<!-- <input type="hidden" name="js_challenge"> -->
<script>const sample = '</scripture><input type="hidden" name="js_challenge">';</script>
<textarea><input type="hidden" name="js_challenge"></textarea>
<xmp><input type="hidden" name="js_challenge"></xmp>
<input-example name="js_challenge"></input-example>
<input type="hidden" data-name="js_challenge">
<div data-example='<input type="hidden" name="js_challenge">'></div>
</article></body></html>`;
		const result = await read(
			() => new Response(article, { headers: { "content-type": "text/html" } }),
			`Markdown Content:\n${POST_MARKDOWN}`,
		);

		expect(result.text).toContain("A challenge page carries markers");
		expect(result.remoteCalls).toEqual([]);
	});
});

describe("read URL a site refuses", () => {
	const servers: Bun.Server<undefined>[] = [];
	const saved = { key: process.env.STEEL_API_KEY, base: process.env.STEEL_BASE_URL };
	beforeEach(() => {
		delete process.env.STEEL_API_KEY;
		delete process.env.STEEL_BASE_URL;
	});
	afterEach(() => {
		for (const server of servers) server.stop(true);
		servers.length = 0;
		for (const [name, value] of [
			["STEEL_API_KEY", saved.key],
			["STEEL_BASE_URL", saved.base],
		] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	async function read(fetchProvider: "auto" | "steel") {
		// Akamai's plain refusal: a 403 with no wall header the reader can name.
		const server = Bun.serve({
			port: 0,
			fetch: () =>
				new Response("<html><body><h1>Access Denied</h1></body></html>", {
					status: 403,
					headers: { "content-type": "text/html" },
				}),
		});
		servers.push(server);
		const origin = `http://127.0.0.1:${server.port}`;
		const remoteCalls: { url: string; key: string | null; body: unknown }[] = [];
		const transport = mockFetch(async (input, init) => {
			const url = String(input);
			if (new URL(url).origin === origin) return fetch(input, init);
			const headers = new Headers(init?.headers);
			remoteCalls.push({
				url,
				key: headers.get("steel-api-key"),
				body: init?.body ? JSON.parse(String(init.body)) : undefined,
			});
			if (url === "https://api.steel.dev/v1/scrape") {
				return Response.json({ content: { markdown: POST_MARKDOWN }, metadata: { statusCode: 200 } });
			}
			return new Response(`Markdown Content:\n${POST_MARKDOWN}`);
		});
		const result = await new ReadTool(makeSession(transport, fetchProvider)).execute("call", {
			path: `${origin}/groceries/search?query=milk`,
		});
		return {
			method: result.details?.method,
			notes: result.details?.notes?.join("\n") ?? "",
			text: result.content.find(block => block.type === "text")?.text ?? "",
			remoteCalls,
			origin,
		};
	}

	it("reads a refused page through Steel when providers.fetch is steel, and through no other reader", async () => {
		process.env.STEEL_API_KEY = "steel-test-key";
		const result = await read("steel");

		expect(result.method).toBe("steel");
		expect(result.text).toContain("# Software 2.0");
		expect(result.remoteCalls).toEqual([
			{
				url: "https://api.steel.dev/v1/scrape",
				key: "steel-test-key",
				body: { url: `${result.origin}/groceries/search?query=milk`, format: ["markdown"] },
			},
		]);
	});

	it("keeps a refused page private when Steel is not chosen, even with a Steel key", async () => {
		process.env.STEEL_API_KEY = "steel-test-key";
		const result = await read("auto");

		expect(result.method).toBe("failed");
		expect(result.text).toContain("Failed to fetch URL (HTTP 403)");
		expect(result.remoteCalls).toEqual([]);
	});
});

describe("read URL browser fallback", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("does not launch a browser on HTTP 401 when browser.enabled is false", async () => {
		const browse = spyOn(browseModule, "browse").mockResolvedValue({ status: 0, url: "", headers: [] });
		spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(() => new Response(null, { status: 401 })));
		const session = { ...makeSession(), settings: Settings.isolated({ "browser.enabled": false }) };

		const result = await new ReadTool(session).execute("call", { path: "https://example.com/private" });

		expect(browse).not.toHaveBeenCalled();
		expect(result.details?.method).toBe("failed");
		expect(result.details?.notes?.join(" ")).toContain("401");
	});

	it("notes the login wall and the browser failure once each, without calling the 200 a failed fetch", async () => {
		using server = Bun.serve({
			port: 0,
			fetch: request =>
				new URL(request.url).pathname === "/issue"
					? Response.redirect(new URL("/users/sign_in", request.url).href, 302)
					: new Response("<html><body><form><input name=login><input type=password></form></body></html>", {
							headers: { "content-type": "text/html" },
						}),
		});
		const origin = `http://127.0.0.1:${server.port}`;
		const daemonError =
			"Shared browser daemon unavailable: Chrome exited with code 127 before it was ready; its last output: chrome: error while loading shared libraries: libnspr4.so";
		spyOn(browseModule, "browse").mockResolvedValue({ status: 0, url: "", headers: [], error: daemonError });
		// The browser step runs only on the default transport, so the page and the remote readers go through it.
		const realFetch = globalThis.fetch;
		spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch((input, init) =>
				new URL(input instanceof Request ? input.url : String(input)).origin === origin
					? realFetch(input, init)
					: new Response("unavailable", { status: 503 }),
			),
		);

		const result = await new ReadTool(makeSession()).execute("call", { path: `${origin}/issue` });
		const notes = result.details?.notes ?? [];

		expect(result.details?.method).toBe("blocked");
		expect(notes).toContain("Blocked by bot protection (login wall, HTTP 200)");
		expect(notes).toContain(`The headless browser failed: ${daemonError}`);
		expect(notes.filter(note => note.includes(daemonError))).toHaveLength(1);
		expect(notes.some(note => note.startsWith("Failed to fetch URL"))).toBe(false);
	});
});
