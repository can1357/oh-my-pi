import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { searchSearXNG } from "@oh-my-pi/pi-coding-agent/web/search/providers/searxng";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { recordingFetch } from "../helpers/Ucodingagen4";

const ENV_KEYS = ["SEARXNG_ENDPOINT", "SEARXNG_TOKEN", "SEARXNG_BASIC_USERNAME", "SEARXNG_BASIC_PASSWORD"] as const;
const ONE_RESULT = { results: [{ title: "r", url: "https://example.com/r" }] };
const basic = (credentials: string) => `Basic ${Buffer.from(credentials, "utf-8").toString("base64")}`;

let agentDir: string | undefined;

afterEach(async () => {
	resetSettingsForTest();
	for (const key of ENV_KEYS) delete process.env[key];
	if (agentDir) {
		// Settings.init opens <agentDir>/agent.db; Windows cannot delete an open database.
		AgentStorage.close();
		await removeWithRetries(agentDir);
		agentDir = undefined;
	}
});

/** Configure SearXNG through env vars (endpoint defaults to searx.example.org). */
function env(vars: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
	process.env.SEARXNG_ENDPOINT = "https://searx.example.org";
	Object.assign(process.env, vars);
}

/** Configure SearXNG through a `searxng:` block of a fresh agent dir's config.yml. */
async function config(...lines: string[]): Promise<void> {
	agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "searxng-"));
	await Bun.write(path.join(agentDir, "config.yml"), ["searxng:", ...lines.map(line => `  ${line}`), ""].join("\n"));
	await Settings.init({ agentDir });
}

/** Run a search and return the response with the search request (and every request made). */
async function search(query: string, respond: (url: URL) => unknown = () => ONE_RESULT, extra = {}) {
	const { fetch, requests } = recordingFetch(respond);
	const response = await searchSearXNG({ query, fetch, ...extra });
	return { response, request: requests.find(request => request.url.pathname === "/search")!, requests };
}

describe("SearXNG web search provider", () => {
	it("sends RFC 7617 Basic auth when username and password are configured", async () => {
		env({
			SEARXNG_ENDPOINT: "https://searx.example.org/",
			SEARXNG_BASIC_USERNAME: "alice",
			SEARXNG_BASIC_PASSWORD: "s3cret",
		});
		const { response, request } = await search(
			"private search",
			() => ({
				results: [{ title: "SearXNG", url: "https://example.com/result", content: "Metasearch result" }],
				suggestions: ["related search"],
			}),
			{ num_results: 1, recency: "week" },
		);
		expect(request.url.origin).toBe("https://searx.example.org");
		expect(request.url.pathname).toBe("/search");
		expect(request.url.searchParams.get("q")).toBe("private search");
		expect(request.url.searchParams.get("format")).toBe("json");
		expect(request.url.searchParams.get("time_range")).toBe("month");
		expect(request.headers.get("Authorization")).toBe(basic("alice:s3cret"));
		expect(response).toMatchObject({
			provider: "searxng",
			relatedQuestions: ["related search"],
			sources: [{ title: "SearXNG", url: "https://example.com/result", snippet: "Metasearch result" }],
		});
	});

	it.each([
		// Engine-hostile operators are demoted; bare-domain site: filters stay.
		[
			"site:github.com/can1357/oh-my-pi inurl:releases site:github.com 17.1.1 release",
			"17.1.1 release github.com/can1357/oh-my-pi releases site:github.com",
			null,
		],
		["docs lang:de site:searxng.org", "docs site:searxng.org", "de"],
		["plain metasearch query", "plain metasearch query", null],
		// External bang tokens are stripped; engine bangs stay.
		["!!g rust !ddg lifetimes", "rust !ddg lifetimes", null],
	])("rewrites %p to q=%p with language %p", async (query, q, language) => {
		env({});
		const { request } = await search(query);
		expect(request.url.searchParams.get("q")).toBe(q);
		expect(request.url.searchParams.get("language")).toBe(language);
	});

	it("sends configured category and safe-search filters and preserves instant answers", async () => {
		await config("endpoint: https://searx.example.org", "categories: news", "safesearch: 2");
		const { response, request } = await search("filtered answers", () => ({
			results: [{ title: "r", url: "https://example.com", snippet: "Fallback snippet" }],
			answers: [
				"  Forty-two  ",
				{ template: "answer/legacy.html", answer: "Legacy answer" },
				{ template: "answer/translations.html", translations: [{ text: "Hallo" }, { text: "Guten Tag" }] },
			],
		}));
		expect(request.url.searchParams.get("categories")).toBe("news");
		expect(request.url.searchParams.get("safesearch")).toBe("2");
		expect(response.answer).toBe("Forty-two\n\nLegacy answer\n\nHallo\nGuten Tag");
		expect(response.sources[0]?.snippet).toBe("Fallback snippet");
	});

	it.each([
		[
			"Basic auth over a bearer token",
			{ SEARXNG_TOKEN: "bearer-token", SEARXNG_BASIC_USERNAME: "alice", SEARXNG_BASIC_PASSWORD: "s3cret" },
			basic("alice:s3cret"),
		],
		[
			"an intentionally empty password",
			{ SEARXNG_BASIC_USERNAME: "alice", SEARXNG_BASIC_PASSWORD: "" },
			basic("alice:"),
		],
		[
			"an intentionally empty username",
			{ SEARXNG_BASIC_USERNAME: "", SEARXNG_BASIC_PASSWORD: "s3cret" },
			basic(":s3cret"),
		],
		["a bearer token without Basic auth", { SEARXNG_TOKEN: "bearer-token" }, "Bearer bearer-token"],
	])("authorizes with %s", async (_name, vars, authorization) => {
		env(vars);
		expect((await search("auth", () => ({ results: [] }))).request.headers.get("Authorization")).toBe(authorization);
	});

	it("reads Basic auth credentials from nested config.yml settings", async () => {
		await config("endpoint: https://searx.example.org", "basicUsername: alice", "basicPassword: s3cret");
		const { request } = await search("settings basic auth", () => ({ results: [] }));
		expect(request.headers.get("Authorization")).toBe(basic("alice:s3cret"));
	});

	it.each([
		[
			{ SEARXNG_BASIC_USERNAME: "alice" },
			"SearXNG Basic auth requires both searxng.basicUsername and searxng.basicPassword",
		],
		[
			{ SEARXNG_BASIC_PASSWORD: "s3cret" },
			"SearXNG Basic auth requires both searxng.basicUsername and searxng.basicPassword",
		],
		[
			{ SEARXNG_BASIC_USERNAME: "alice:admin", SEARXNG_BASIC_PASSWORD: "s3cret" },
			"SearXNG Basic auth username cannot contain ':'",
		],
		[
			{ SEARXNG_BASIC_USERNAME: "alice\u0007", SEARXNG_BASIC_PASSWORD: "s3cret" },
			"SearXNG Basic auth credentials must not contain RFC 7617 control characters",
		],
		[
			{ SEARXNG_BASIC_USERNAME: "alice", SEARXNG_BASIC_PASSWORD: "s3cret\u0001" },
			"SearXNG Basic auth credentials must not contain RFC 7617 control characters",
		],
	])("rejects invalid Basic auth %o", async (vars, message) => {
		env(vars);
		await expect(searchSearXNG({ query: "invalid auth" })).rejects.toThrow(message);
	});

	it("falls back to SEARXNG_ENDPOINT/SEARXNG_TOKEN when config.yml leaves them blank or null", async () => {
		await config('endpoint: ""', "token:");
		env({ SEARXNG_ENDPOINT: "https://searx-env.example.org", SEARXNG_TOKEN: "env-token" });
		const { request } = await search("blank config", () => ({ results: [] }));
		expect(request.url.origin).toBe("https://searx-env.example.org");
		expect(request.headers.get("Authorization")).toBe("Bearer env-token");
	});

	it("resolves engine shortcuts via /config, passing them verbatim when /config is unavailable", async () => {
		await config("endpoint: https://searx-shortcuts.example.org", 'engines: "ddg, Brave, unknown"');
		const engines = [
			{ name: "duckduckgo", shortcut: "ddg" },
			{ name: "brave", shortcut: "br" },
		];
		const resolved = await search("engine selection", url => (url.pathname === "/config" ? { engines } : ONE_RESULT));
		expect(resolved.request.url.searchParams.get("engines")).toBe("duckduckgo,brave,unknown");

		resetSettingsForTest();
		AgentStorage.close();
		await removeWithRetries(agentDir!);
		await config("endpoint: https://searx-noconfig.example.org", 'engines: "ddg,brave"');
		const fallback = await search("fallback engines", url =>
			url.pathname === "/config" ? new Response("forbidden", { status: 403 }) : ONE_RESULT,
		);
		expect(fallback.request.url.searchParams.get("engines")).toBe("ddg,brave");
	});

	it("treats empty SearXNG results with upstream failures as a provider error", async () => {
		env({});
		const { fetch } = recordingFetch(() => ({
			results: [],
			unresponsive_engines: [
				["brave", "Suspended: too many requests"],
				["duckduckgo", "CAPTCHA"],
			],
		}));
		const error = await searchSearXNG({ query: "throttled search", fetch }).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect((error as Error).message).toBe(
			"SearXNG returned no usable results; upstream engines failed: brave: Suspended: too many requests; duckduckgo: CAPTCHA",
		);
	});
});
