import { afterAll, beforeAll, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { fetchReadUrl } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { toolSession } from "../helpers/ucodingagen7";

const filler = "Page content that a reader must not silently replace with a site-wide alternate. ".repeat(6);
const markdown = "text/markdown";
const feed = "application/rss+xml";
const codeExamples =
	"    first();\n\n\n    second();\n\n\n````js\nthird();\n```\n\n\nfourth();\n````\n\n\n<pre>last\n\n\nline</pre>\n\n\nDone.";
const response = (body: string, type = "text/html") => new Response(body, { headers: { "content-type": type } });
const link = (type: string, href: string) => `<link rel="alternate" type="${type}" href="${href}">`;
const html = (title: string, ...alternates: string[]) =>
	response(
		`<!doctype html><title>${title}</title>${alternates.join("")}<main><h1>${title}</h1><p>${filler}</p></main>`,
	);
const rss = (title: string) =>
	response(
		`<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><item><title>Entry</title><description>${filler}</description></item></channel></rss>`,
		feed,
	);
let server: Bun.Server<undefined>;
let origin: string;
beforeAll(() => {
	server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		routes: {
			"/": () => html("HOMEPAGE_BODY", link(feed, `${origin}/blog/rss.xml`)),
			"/pricing/": () => html("PRICING_BODY", link(markdown, "/llms.txt"), link(markdown, "/llms.md")),
			"/guide/": () => html("GUIDE_BODY", link(markdown, "/guide/index.txt")),
			"/guide/index.txt": () => response(`# GUIDE_MARKDOWN\n\n${filler}`, markdown),
			"/examples.md": () => response(codeExamples, markdown),
			"/llms.txt": () => response(`# SITE_WIDE_LLMS_TXT\n\n${filler}`, "text/plain"),
			"/llms.md": () => response(`# SITE_WIDE_LLMS_MD\n\n${filler}`, markdown),
			"/blog/rss.xml": () => rss("BLOG"),
			"/posts/one": () => html("POST_BODY", link(feed, "/posts/one/comments.xml")),
			"/posts/one/comments.xml": () => rss("POST_COMMENTS"),
			"/app": () =>
				response(
					`<!doctype html><title>App</title>${link(feed, "/app/index.xml")}<div id="root"></div><script>start()</script>`,
				),
			"/app/index.xml": () => rss("APP_FEED"),
			"/release_notes.html": () => html("nvCOMP 6.0.0"),
			"/release_notes.html.md": () => response(`# nvcomp 5.1.0\n\n${filler}`, markdown),
			"/self-hosted/releases/": () => html("Releases & Upgrading"),
			"/self-hosted/releases/index.html.md": () =>
				response(`---\ntitle: "Page Not Found"\n---\n# Page Not Found\n\n${filler}`, markdown),
		},
		fetch: () => new Response("Not found", { status: 404 }),
	});
	origin = server.url.origin;
});
afterAll(() => server.stop(true));

const session = toolSession(process.cwd(), { settings: Settings.isolated({ "fetch.enabled": true }) });
const read = (path: string) => fetchReadUrl(session, { path: `${origin}${path}` });

it.each([
	["/", "HOMEPAGE_BODY", /BLOG/],
	["/pricing/", "PRICING_BODY", /SITE_WIDE_LLMS_(TXT|MD)/],
	["/release_notes.html", "nvCOMP 6.0.0", /nvcomp 5.1.0/],
	["/self-hosted/releases/", "Releases & Upgrading", /Page Not Found/],
	["/posts/one", "POST_BODY", /POST_COMMENTS/],
] as const)("reads %s instead of substituting the unrelated alternate", async (path, marker, unrelated) => {
	const result = await read(path);
	expect(result.details.finalUrl).toBe(`${origin}${path}`);
	expect(result.content).toContain(marker);
	expect(result.content).not.toMatch(unrelated);
});

it("uses a page-specific markdown alternate even though its extension is .txt", async () => {
	const result = await read("/guide/");
	const url = `${origin}/guide/index.txt`;
	expect(result.details).toMatchObject({ method: "alternate-markdown", finalUrl: url });
	expect(result.content).toContain("GUIDE_MARKDOWN");
	expect(result.output).toContain(`URL: ${url}`);
});

it("compacts prose without changing blank lines inside Markdown source blocks", async () => {
	const result = await read("/examples.md");
	expect(result.content).toBe(
		"    first();\n\n\n    second();\n\n````js\nthird();\n```\n\n\nfourth();\n````\n\n<pre>last\n\n\nline</pre>\n\nDone.",
	);
});

it("falls back to the page-specific feed if the original page renders no content", async () => {
	const result = await read("/app");
	expect(result.details.method).toBe("alternate-feed");
	expect(result.details.notes).toContain(`Used feed alternate: ${origin}/app/index.xml`);
	expect(result.content).toContain("APP_FEED");
});
