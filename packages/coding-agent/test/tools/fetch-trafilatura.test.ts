import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { Api, AuthStorage, Model } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { fetchReadUrl } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { GITLAB_HOST_ENV_VARS, gitlab, resolveGitlabApiToken } from "@oh-my-pi/pi-coding-agent/utils/gitlab";
import * as reader from "@oh-my-pi/pi-coding-agent/web/read";
import * as scraperUtils from "@oh-my-pi/pi-coding-agent/web/scrapers/utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { mockFetch } from "../helpers/fetch-mock";

const ORIGIN = "https://example.com";

const typed = (body: string, contentType: string) => new Response(body, { headers: { "content-type": contentType } });
const html = (body: string) => typed(body, "text/html");
const pdf = () => typed("%PDF-1.4 stub", "application/pdf");

function session(settings = Settings.isolated({ "providers.fetch": "local" })): ToolSession {
	return { cwd: process.cwd(), hasUI: false, settings, getSessionFile: () => null, getSessionSpawns: () => null };
}

/** Reads `ORIGIN + target` against routed fake pages, recording every requested URL. */
function readUrl(pages: Record<string, (url: URL) => Response>, target = "/page") {
	const requests: string[] = [];
	const fetch = mockFetch(input => {
		const url = new URL(String(input));
		requests.push(url.href);
		return pages[url.pathname]?.(url) ?? new Response(null, { status: 404 });
	});
	return { requests, result: fetchReadUrl({ ...session(), fetch }, { path: `${ORIGIN}${target}` }) };
}

const readHtml = async (body: string) => (await readUrl({ "/page": () => html(body) }).result).content;

afterEach(() => vi.restoreAllMocks());

describe("read URL content extraction", () => {
	it("keeps rows of a collapsed panel but not template or script text", async () => {
		const content = await readHtml(`<main><h1>Product information</h1>
<button aria-expanded="false">Item details</button>
<div style="display:none"><table><tr><td>Brand</td><td>Wakefit</td></tr><tr><td>Country of Origin</td><td>India</td></tr></table></div>
<template><p>Template-only claim</p></template>
<script>window.scriptOnlyClaim = "Script-only claim";</script></main>`);

		expect(content).toMatch(/Brand[\s|]+Wakefit/);
		expect(content).toMatch(/Country of Origin[\s|]+India/);
		expect(content).not.toMatch(/Template-only claim|Script-only claim/);
	});

	it("drops data: image payloads (svg, uppercase scheme, Markdown title) while keeping text and alt", async () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
		const content = await readHtml(`<article>
<a href="/blog/"><svg viewBox="0 0 32 32"><path d="${"M0 0h32v32H0z ".repeat(40)}"/></svg>All posts</a>
<h1>Launch post</h1>
<img src="data:image/png;base64,${png}" alt="Benchmark chart">
<img src="DATA:image/png;base64,${png}" alt="Upper chart">
<img src="data:image/png;base64,${png}" alt="Titled chart" title="caption">
<p>Article text that the reader must keep intact for the model.</p></article>`);

		expect(content).not.toContain(png);
		expect(content.toLowerCase()).not.toContain("data:");
		expect(content).not.toContain("caption");
		for (const kept of ["All posts", "Benchmark chart", "Upper chart", "Titled chart", "Article text"]) {
			expect(content).toContain(kept);
		}
	});

	const ARTICLE = `<article><h1>Estuary monitoring</h1>
<p>Scientists tracked coastal currents by measuring the changing salinity of the estuary every six hours.</p>
<div class="post-comments"><p>A reader asks how the stations were calibrated.</p></div>
<ul><li><a href="/">Home</a></li><li><a href="/shop">Shop</a></li><li><a href="/contact">Contact</a></li></ul>
<p>During the dry season the monitoring stations still detected <em>freshwater</em> flowing seaward below the surface.</p>
</article>`;

	it("renders the complete article alongside comments, link lists, and a visible JavaScript notice", async () => {
		const content = await readHtml(
			`<div><p>Please enable JavaScript to load the interactive tide chart.</p></div>${ARTICLE}
<template><p>Hidden tide chart placeholder.</p></template>`,
		);

		expect(content).toContain("# Estuary monitoring");
		expect(content).toContain(
			"Scientists tracked coastal currents by measuring the changing salinity of the estuary every six hours.",
		);
		expect(content).toContain(
			"During the dry season the monitoring stations still detected *freshwater* flowing seaward below the surface.",
		);
		expect(content).toContain("A reader asks how the stations were calibrated.");
		expect(content).toContain(`[Home](${ORIGIN}/)`);
		expect(content).toContain(`[Shop](${ORIGIN}/shop)`);
		expect(content).toContain(`[Contact](${ORIGIN}/contact)`);
		expect(content).toContain("Please enable JavaScript to load the interactive tide chart.");
		expect(content).not.toContain("Hidden tide chart placeholder.");
	});

	it("keeps useful context when the main outline alone is too short", async () => {
		const supplementary =
			"Plain text outside the article frame is useful context when the article is a short outline.";
		expect(await readHtml(`<main><p>Tiny outline.</p></main><div>${supplementary}</div>`)).toContain(supplementary);
	});
});

describe("read URL: short-line documentation and linked documents", () => {
	it("reads the document a short wrapper page links to", async () => {
		vi.spyOn(scraperUtils, "convertWithMarkit").mockResolvedValue({
			ok: true,
			content: `# Annual report 2025\n\n${"DOCUMENT_ONLY_MARKER revenue and costs by segment. ".repeat(20)}`,
		});
		const items = Array.from({ length: 12 }, (_, i) => `<li>Report fact ${i + 1}</li>`);
		const wrapper = `<html><head><title>Annual report</title></head><body><main>
<h1>Annual report 2025</h1><ul>${items.join("")}</ul>
<p><a href="/report.pdf">Download PDF</a></p></main></body></html>`;
		const { result } = readUrl({ "/page": () => html(wrapper), "/report.pdf": pdf });

		expect((await result).content).toContain("DOCUMENT_ONLY_MARKER");
	});

	it("keeps a short-line API reference whose footer links a document instead of treating it as navigation", async () => {
		const rows = Array.from({ length: 12 }, (_, i) => `<tr><td><code>option_${i}</code></td><td>int</td></tr>`);
		const page = `<html><head><title>run() reference</title></head><body>
<nav><a href="/">Home</a><a href="/api">API</a></nav>
<main><h1>run()</h1><p>Runs one fixture and returns its result, raising on the first failed check.</p>
<h2>Arguments</h2><table><thead><tr><th>Name</th><th>Type</th></tr></thead><tbody>${rows.join("")}</tbody></table>
<h2>Example</h2><pre><code>import harness
r = harness.run("docs")
print(r.ok)
print(r.time)</code></pre>
<h2>Returns</h2><ul><li>ok: bool</li><li>time: float</li><li>log: str</li></ul>
<p>LAST_NEEDLE: the result object is immutable.</p></main>
<footer><a href="/legal/terms.pdf">Terms of service</a></footer></body></html>`;
		const { requests, result } = readUrl({ "/page": () => html(page), "/legal/terms.pdf": pdf });
		const { content, details } = await result;

		expect(content).toContain("option_11");
		expect(content).toContain("LAST_NEEDLE");
		expect(content).toContain(`[Terms of service](${ORIGIN}/legal/terms.pdf)`);
		expect(details.notes.join("\n")).not.toContain("mostly navigation");
		expect(requests.every(url => url.startsWith(ORIGIN))).toBe(true);
		expect(requests).not.toContain(`${ORIGIN}/legal/terms.pdf`);
	});
});

// RSS: channel title, item title, date, description text, <link> body.
// Atom: feed title, entry dates, summary with content fallback.
describe("read URL RSS/Atom feeds (#15954)", () => {
	it.each([
		[
			"application/rss+xml",
			`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
<title>Fluxer blog</title><link>https://example.test/</link><description>Channel</description>
<item><title>Mobile clients &amp; v2</title><link>https://example.test/rss-item</link><description><![CDATA[<p>Open source <b>mobile</b> apps.</p>]]></description><pubDate>Mon, 15 Jun 2026 12:00:00 +0000</pubDate></item>
</channel></rss>`,
			[
				"# Fluxer blog\n",
				"## Mobile clients & v2\n*Mon, 15 Jun 2026 12:00:00 +0000*\n\nOpen source mobile apps.\n",
				"[Read more](https://example.test/rss-item)",
			],
		],
		[
			"application/atom+xml",
			`<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom title</title>
<entry><title>First entry</title><link href="https://example.test/atom-entry"/><updated>2026-06-15T12:00:00Z</updated><summary>Entry summary</summary></entry>
<entry><title>Second entry</title><content>Entry content</content></entry></feed>`,
			[
				"# Atom title\n",
				"## First entry\n*2026-06-15T12:00:00Z*\n\nEntry summary\n\n[Read more](https://example.test/atom-entry)",
				"## Second entry\nEntry content\n",
			],
		],
	])("renders a %s feed", async (contentType, body, expected) => {
		const page = await readUrl({ "/feed.xml": () => typed(body, contentType) }, "/feed.xml").result;

		expect(page.details.method).toBe("feed");
		for (const fragment of expected) expect(page.content).toContain(fragment);
		expect(page.content).not.toContain("Untitled");
	});
});

describe("?q= on an http(s) URL", () => {
	it("runs a jq filter locally over returned JSON, but sends a search term to the server", async () => {
		const items = () => Response.json({ items: [{ name: "first" }, { name: "second" }] });
		const jq = readUrl({ "/items.json": items }, "/items.json?q=.items[1].name");
		expect((await jq.result).content.trim()).toBe('"second"');
		expect(jq.requests).toEqual([`${ORIGIN}/items.json`]);

		const search = readUrl(
			{ "/search": url => html(`<main><h1>Results for ${url.searchParams.get("q")}</h1></main>`) },
			"/search?q=bun+test",
		);
		expect((await search.result).content).toContain("Results for bun test");
	});
});

describe("URL site handlers use their session settings", () => {
	const authStorages: AuthStorage[] = [];
	const YOUTUBE = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
	afterEach(() => {
		for (const authStorage of authStorages.splice(0)) authStorage.close();
	});

	function stubReader() {
		return vi.spyOn(reader, "readUrl").mockImplementation(async url => ({
			kind: "page",
			url,
			content: "Example page",
			contentType: "text/plain",
			notes: [],
			responseHeaders: [],
		}));
	}

	it("forwards the web model role and its credentials to site handlers, which raw reads disable", async () => {
		const readUrlSpy = stubReader();
		const settings = Settings.isolated();
		settings.setModelRole("web", "xai/grok-4.7");
		cfgRetryFallbackChains.set(settings, { web: [] });
		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("xai", "test-xai-key");
		const url = "https://x.com/jack/status/20";

		await fetchReadUrl(
			{
				...session(settings),
				modelRegistry: new ModelRegistry(authStorage, undefined, { settings, cacheDbPath: ":memory:" }),
			},
			{ path: url },
		);

		expect(readUrlSpy).toHaveBeenCalledWith(
			url,
			expect.objectContaining({
				sites: true,
				siteCredentials: expect.arrayContaining([{ site: "x", token: "test-xai-key" }]),
				siteSettings: expect.arrayContaining([{ key: "x.model", value: "grok-4.7" }]),
			}),
		);

		await fetchReadUrl(session(), { path: YOUTUBE, raw: true });
		expect(readUrlSpy).toHaveBeenLastCalledWith(YOUTUBE, expect.objectContaining({ sites: false }));
	});

	describe("gitlab.com URLs", () => {
		const MR = "https://gitlab.com/group/project/-/merge_requests/7";
		const TOKEN_ENV = ["GITLAB_TOKEN", "GITLAB_ACCESS_TOKEN", "OAUTH_TOKEN"] as const;
		const SAVED_ENV = [...TOKEN_ENV, ...GITLAB_HOST_ENV_VARS];
		const savedEnv = Object.fromEntries(SAVED_ENV.map(name => [name, process.env[name]]));
		// A developer's own GitLab host would decide whose token goes to gitlab.com.
		beforeEach(() => {
			for (const name of GITLAB_HOST_ENV_VARS) delete process.env[name];
		});
		afterEach(() => {
			for (const name of SAVED_ENV) {
				if (savedEnv[name] === undefined) delete process.env[name];
				else process.env[name] = savedEnv[name];
			}
		});
		function clearTokenEnv() {
			for (const name of TOKEN_ENV) delete process.env[name];
		}
		/**
		 * Fakes glab: `config get <key>` answers from `config`; an `api` call rotates `token` to `refreshed` the way
		 * glab renews an expired login. Records every argv with the signal it was run under.
		 */
		function stubGlab(config: Record<string, string>, refreshed?: string, apiCall?: () => Promise<void>) {
			const calls: { args: string[]; signal: AbortSignal | undefined }[] = [];
			vi.spyOn(gitlab, "available").mockReturnValue(true);
			vi.spyOn(gitlab, "run").mockImplementation(async (_cwd, args, signal) => {
				calls.push({ args, signal });
				if (args[0] === "api") {
					await apiCall?.();
					if (refreshed !== undefined) config.token = refreshed;
					return { exitCode: 0, stdout: "", stderr: "" };
				}
				const value = args[0] === "config" && args[1] === "get" ? config[args[2]!] : undefined;
				return value === undefined
					? { exitCode: 1, stdout: "", stderr: "" }
					: { exitCode: 0, stdout: `${value}\n`, stderr: "" };
			});
			return calls;
		}
		const gitlabCredential = (readUrlSpy: ReturnType<typeof stubReader>) =>
			readUrlSpy.mock.calls[0]?.[1]?.siteCredentials?.find(credential => credential.site === "gitlab");
		it("sends glab's login token to the GitLab handler", async () => {
			clearTokenEnv();
			const readUrlSpy = stubReader();
			const calls = stubGlab({
				token: "glab-token",
				oauth2_expiry_date: new Date(Date.now() + 3_600_000).toISOString(),
			});

			await fetchReadUrl(session(), { path: MR });

			expect(gitlabCredential(readUrlSpy)).toEqual({ site: "gitlab", token: "glab-token" });
			expect(calls.some(call => call.args[0] === "api")).toBe(false);
		});

		it("hands out glab's renewed token after refreshing an expired login", async () => {
			clearTokenEnv();
			const readUrlSpy = stubReader();
			stubGlab({ token: "old", oauth2_expiry_date: new Date(Date.now() - 1_000).toISOString() }, "refreshed");

			await fetchReadUrl(session(), { path: MR });

			expect(gitlabCredential(readUrlSpy)?.token).toBe("refreshed");
		});

		it("reads without credentials when glab fails, instead of failing the read", async () => {
			clearTokenEnv();
			const readUrlSpy = stubReader();
			vi.spyOn(gitlab, "available").mockReturnValue(true);
			vi.spyOn(gitlab, "run").mockRejectedValue(new Error("keyring unavailable"));

			await fetchReadUrl(session(), { path: MR });

			expect(readUrlSpy).toHaveBeenCalledTimes(1);
			expect(gitlabCredential(readUrlSpy)).toBeUndefined();
		});

		it("stops waiting for glab after the read budget and goes out unauthenticated", async () => {
			clearTokenEnv();
			const release = Promise.withResolvers<void>();
			stubGlab(
				{ token: "late", oauth2_expiry_date: new Date(Date.now() - 1_000).toISOString() },
				"late",
				() => release.promise,
			);

			try {
				expect(await resolveGitlabApiToken("gitlab.com", { timeoutMs: 20 })).toBeUndefined();
			} finally {
				release.resolve();
			}
		});

		it("lets an in-progress glab refresh finish when the caller cancels, and shares it with the next read", async () => {
			clearTokenEnv();
			const release = Promise.withResolvers<void>();
			const calls = stubGlab(
				{ token: "old", oauth2_expiry_date: new Date(Date.now() - 1_000).toISOString() },
				"refreshed",
				() => release.promise,
			);
			const controller = new AbortController();

			const cancelled = resolveGitlabApiToken("gitlab.com", { signal: controller.signal, timeoutMs: 5_000 });
			await Bun.sleep(10);
			controller.abort();
			await expect(cancelled).rejects.toBeInstanceOf(ToolAbortError);

			const next = resolveGitlabApiToken("gitlab.com", { timeoutMs: 5_000 });
			release.resolve();
			expect(await next).toBe("refreshed");
			const refreshes = calls.filter(call => call.args[0] === "api");
			expect(refreshes).toHaveLength(1);
			expect(refreshes[0]?.signal).toBeUndefined();
		});

		it("keeps a token for another configured GitLab host away from gitlab.com", async () => {
			process.env.GITLAB_TOKEN = "corp-token";
			process.env.GITLAB_HOST = "gitlab.corp.example";
			const readUrlSpy = stubReader();
			stubGlab({ token: "glab-token" });

			await fetchReadUrl(session(), { path: MR });

			expect(gitlabCredential(readUrlSpy)?.token).toBe("glab-token");
		});

		it("prefers a GitLab token env var and never runs glab for it", async () => {
			process.env.GITLAB_TOKEN = "env-token";
			const readUrlSpy = stubReader();
			const calls = stubGlab({ token: "glab-token" });

			await fetchReadUrl(session(), { path: MR });

			expect(gitlabCredential(readUrlSpy)?.token).toBe("env-token");
			expect(calls).toEqual([]);
		});

		it("sends no GitLab token to other hosts, raw reads, or without a login", async () => {
			clearTokenEnv();
			const readUrlSpy = stubReader();
			const calls = stubGlab({});

			await fetchReadUrl(session(), { path: MR });
			expect(
				readUrlSpy.mock.calls[0]?.[1]?.siteCredentials?.find(credential => credential.site === "gitlab"),
			).toBeUndefined();

			readUrlSpy.mockClear();
			stubGlab({ token: "glab-token" });
			await fetchReadUrl(session(), { path: "https://gitlab.example.com/group/project" });
			await fetchReadUrl(session(), { path: MR, raw: true });
			for (const [, options] of readUrlSpy.mock.calls) {
				expect(options?.siteCredentials ?? []).not.toContainEqual(expect.objectContaining({ site: "gitlab" }));
			}
			expect(calls.filter(call => call.args.includes("token"))).toHaveLength(1);
		});
	});

	describe("under --offline", () => {
		const url = "https://x.com/jack/status/20";

		function xaiRegistry(settings: Settings) {
			settings.setModelRole("web", "xai/grok-4.7");
			cfgRetryFallbackChains.set(settings, { web: [] });
			const authStorage = createInMemoryAuthStorage();
			authStorages.push(authStorage);
			authStorage.keys.setRuntime("xai", "test-xai-key");
			return new ModelRegistry(authStorage, undefined, { settings, cacheDbPath: ":memory:" });
		}

		function offlineSession(settings: Settings, modelRegistry: ModelRegistry, activeModel?: Model<Api>): ToolSession {
			return { ...session(settings), modelRegistry, getActiveModel: () => activeModel };
		}

		it("keeps the X URL off an xAI model when the session runs on another provider", async () => {
			const readUrlSpy = stubReader();
			const settings = Settings.isolated({ "models.offline": true });
			const modelRegistry = xaiRegistry(settings);
			const sessionModel = modelRegistry.find("anthropic", "claude-sonnet-4-5");
			expect(sessionModel?.provider).toBe("anthropic");

			await fetchReadUrl(offlineSession(settings, modelRegistry, sessionModel), { path: url });

			const options = readUrlSpy.mock.calls[0]?.[1];
			expect(options?.siteCredentials).not.toContainEqual(expect.objectContaining({ site: "x" }));
			expect(options?.siteSettings).not.toContainEqual(expect.objectContaining({ key: "x.model" }));
		});

		it("keeps the X URL off an xAI model when the session has no active model", async () => {
			const readUrlSpy = stubReader();
			const settings = Settings.isolated({ "models.offline": true });
			const modelRegistry = xaiRegistry(settings);

			await fetchReadUrl(offlineSession(settings, modelRegistry), { path: url });

			expect(readUrlSpy.mock.calls[0]?.[1]?.siteCredentials).not.toContainEqual(
				expect.objectContaining({ site: "x" }),
			);
		});

		it("still reads X through xAI when the session itself runs on xai", async () => {
			const readUrlSpy = stubReader();
			const settings = Settings.isolated({ "models.offline": true });
			const modelRegistry = xaiRegistry(settings);
			const sessionModel = modelRegistry.find("xai", "grok-4.7");
			expect(sessionModel?.provider).toBe("xai");

			await fetchReadUrl(offlineSession(settings, modelRegistry, sessionModel), { path: url });

			expect(readUrlSpy.mock.calls[0]?.[1]?.siteCredentials).toContainEqual({ site: "x", token: "test-xai-key" });
		});

		it("skips an xai-oauth model earlier in the web role chain and reads through the session's xai provider", async () => {
			const readUrlSpy = stubReader();
			const settings = Settings.isolated({ "models.offline": true });
			const modelRegistry = xaiRegistry(settings);
			modelRegistry.authStorage.keys.setRuntime("xai-oauth", "test-oauth-key");
			settings.setModelRole("web", "xai-oauth/grok-4.7");
			cfgRetryFallbackChains.set(settings, { web: ["xai/grok-4.7"] });
			const sessionModel = modelRegistry.find("xai", "grok-4.7");
			expect(sessionModel?.provider).toBe("xai");

			await fetchReadUrl(offlineSession(settings, modelRegistry, sessionModel), { path: url });

			const options = readUrlSpy.mock.calls[0]?.[1];
			expect(options?.siteCredentials).toContainEqual({ site: "x", token: "test-xai-key" });
			expect(options?.siteSettings).toContainEqual({ key: "x.provider", value: "xai" });
		});
	});
});
