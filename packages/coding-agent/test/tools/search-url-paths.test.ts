import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	parseSearchPath,
	relativeSearchResultPath,
	searchResultName,
} from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { mockFetch } from "../helpers/fetch-mock";
import { rejectionOf } from "../helpers/rejection";

function createSession(testDir: string, request: Parameters<typeof mockFetch>[0]): ToolSession {
	const sessionFile = path.join(testDir, "session.jsonl");
	const artifactsDir = sessionFile.slice(0, -6);
	let nextArtifactId = 0;
	return {
		cwd: testDir,
		hasUI: false,
		fetch: mockFetch(request),
		getSessionFile: () => sessionFile,
		getArtifactsDir: () => artifactsDir,
		getSessionSpawns: () => "*",
		allocateOutputArtifact: async () => {
			const id = String(nextArtifactId++);
			return { id, path: path.join(artifactsDir, `${id}.log`) };
		},
		settings: Settings.isolated({
			"fetch.enabled": true,
			"grep.contextBefore": 0,
			"grep.contextAfter": 0,
			"astGrep.enabled": true,
			"astEdit.enabled": true,
			"edit.mode": "hashline",
			"tools.commands": false,
		}),
	};
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.flatMap(entry => (entry.type === "text" ? [entry.text ?? ""] : [])).join("\n");
}

describe("search tools with external URL paths", () => {
	let testDir: string;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "search-url-paths-"));
	});

	afterEach(async () => {
		await removeWithRetries(testDir);
	});

	/** The `name` tool of a session whose fetches only answer `url` with `body`. */
	async function toolWith(name: string, url: string, body: string | (() => Response)) {
		const request = vi.fn<Parameters<typeof mockFetch>[0]>(input => {
			if (input !== url) return new Response(null, { status: 404 });
			return typeof body === "function" ? body() : new Response(body, { headers: { "content-type": "text/plain" } });
		});
		const tool = (await createTools(createSession(testDir, request))).find(entry => entry.name === name);
		if (!tool) throw new Error(`${name} is not available`);
		return { tool, request };
	}

	it.each([
		["fetches a URL and greps the rendered text", "https://example.com/notes.txt", "https://example.com/notes.txt"],
		[
			"materializes a scheme-less www. scope like its canonical spelling",
			"www.example.com/notes.txt",
			"https://www.example.com/notes.txt",
		],
		[
			"repairs a collapsed https:/ scheme before materializing",
			"https:/example.com/notes.txt",
			"https://example.com/notes.txt",
		],
	])("search %s", async (_name, input, canonical) => {
		const { tool, request } = await toolWith("grep", canonical, "alpha\nremote needle\nomega\n");
		const text = resultText(await tool.execute("search-url", { pattern: "remote needle", path: input }));
		expect(text).toContain("remote needle");
		expect(text).not.toContain("Cannot search external URL");
		expect(request).toHaveBeenCalledWith(canonical, expect.anything());
	});

	it("refetches the same URL before each search", async () => {
		let body = "first needle\n";
		const { tool, request } = await toolWith("grep", "https://example.com/live.txt", () => new Response(body));
		const args = { pattern: "first|second", path: "https://example.com/live.txt" };
		const first = await tool.execute("search-url-first", args);
		body = "second needle\n";
		const second = await tool.execute("search-url-second", args);

		expect(resultText(first)).toContain("first needle");
		expect(resultText(second)).toContain("second needle");
		expect(resultText(second)).not.toContain("first needle");
		expect(request).toHaveBeenCalledTimes(2);
	});

	it("search applies URL line-range selectors after materialization", async () => {
		const { tool } = await toolWith(
			"grep",
			"https://example.com/notes.txt",
			"outside before\nremote needle\noutside after\n",
		);
		const text = resultText(
			await tool.execute("search-url-range", {
				pattern: "outside|remote needle",
				path: "https://example.com/notes.txt:2-2",
			}),
		);
		expect(text).toContain("remote needle");
		expect(text).not.toContain("outside");
	});

	it("ast_edit rejects external URLs instead of staging read-cache files", async () => {
		const { tool } = await toolWith("ast_edit", "https://example.com/snippet.ts", "legacyWrap(x, value)\n");
		await expect(
			tool.execute("ast-edit-url", {
				ops: [{ pat: "legacyWrap($A, $B)", out: "modernWrap($A, $B)" }],
				paths: ["https://example.com/snippet.ts"],
			}),
		).rejects.toThrow("Cannot rewrite external URL");
	});

	it("ast_grep distinguishes a failed URL from an empty source file", async () => {
		const { tool } = await toolWith("ast_grep", "https://example.com/empty.ts", "");
		const missing = "https://example.com/missing.ts?token=private-marker:raw";
		const error = await rejectionOf(tool.execute("missing", { pat: "needle", path: missing }));
		expect(error).toBeInstanceOf(Error);
		expect(String(error)).toContain("missing.ts:raw");
		expect(String(error)).toContain("HTTP 404");
		expect(String(error)).not.toContain("private-marker");
		const empty = await tool.execute("empty", { pat: "needle", path: "https://example.com/empty.ts" });
		expect(resultText(empty)).toContain("No matches found");
	});

	it.each([".private_marker", ".private_marker%5B"])(
		"ast_grep reports a JSON 404 without applying or exposing the jq filter %s",
		async query => {
			const url = "https://example.com/missing.json";
			const { tool } = await toolWith("ast_grep", url, () => Response.json({ error: "missing" }, { status: 404 }));
			const error = await rejectionOf(tool.execute("missing", { pat: "needle", path: `${url}?q=${query}` }));
			expect(String(error)).toContain("HTTP 404");
			expect(String(error)).not.toContain("private_marker");
		},
	);

	it("ast_grep reports bot protection instead of a search miss for a 200 challenge", async () => {
		const url = "https://example.com/wall.ts";
		const { tool } = await toolWith("ast_grep", url, () => {
			return new Response("<html><body>Just a moment...</body></html>", {
				status: 200,
				headers: { "content-type": "text/html", "cf-mitigated": "challenge" },
			});
		});
		const error = await rejectionOf(tool.execute("blocked", { pat: "needle", path: url }));
		expect(String(error)).toContain("bot protection");
		expect(String(error)).toContain("HTTP 200");
	});

	it("reports the host and port but not user info for a failed scheme-less search", async () => {
		const { tool } = await toolWith("ast_grep", "https://example.com/empty.ts", "");
		const path = "www.private-marker@example.com:8080/missing.ts:raw";
		const error = await rejectionOf(tool.execute("missing", { pat: "needle", path }));
		expect(String(error)).toContain("example.com:8080/missing.ts:raw");
		expect(String(error)).not.toContain("private-marker");
	});

	/** The `name` tool of a session whose fetches follow `redirects`, answer `pages` and 404 for the rest. */
	async function toolWithPages(name: string, pages: Record<string, string>, redirects: Record<string, string> = {}) {
		const session = createSession(testDir, input => {
			// As over the wire: the fragment is never sent, and the response reports the URL that answered.
			const requested = String(input).split("#", 1)[0];
			const url = redirects[requested] ?? requested;
			if (!(url in pages)) return new Response(null, { status: 404 });
			const type = url.endsWith(".json") ? "application/json" : "text/plain";
			const response = new Response(pages[url], { headers: { "content-type": type } });
			return Object.defineProperty(response, "url", { value: url });
		});
		const tool = (await createTools(session)).find(entry => entry.name === name);
		if (!tool) throw new Error(`${name} is not available`);
		return tool;
	}

	it.each([
		["grep", { pattern: "needle" }],
		["ast_grep", { pat: "needle", lang: "ts" }],
	])("%s names each page of a URL list", async (name, query) => {
		const tool = await toolWithPages(name, {
			"https://example.com/none.ts": "other;\n",
			"https://example.com/a.ts?token=private-marker": "needle;\n",
			"https://example.com/b.ts": "other;\nneedle;\n",
		});
		await Bun.write(path.join(testDir, "local.ts"), "needle;\n");
		const none = "https://example.com/none.ts";
		const list = [none, "https://example.com/a.ts?token=private-marker", "https://example.com/b.ts", "local.ts"];
		const hits = resultText(await tool.execute("hits", { ...query, path: list.join(";") }));
		expect(hits).toMatch(/^# https:\/\/example\.com\/a\.ts\n\*1\|needle/m);
		expect(hits).toMatch(/^# https:\/\/example\.com\/b\.ts\n\*2\|needle/m);
		// Only the local file can be edited, so only it gets an anchor.
		expect(hits).toMatch(/^# local\.ts#[0-9A-F]{4}\n/m);
		expect(hits).not.toContain("none.ts");
		expect(hits).not.toContain("private-marker");
	});

	it("heads matches per page, not per entry, when names match", async () => {
		const url = "https://example.com/data.json";
		const tool = await toolWithPages("grep", { [url]: '{"a":"needle one","b":"needle two"}' });
		const text = resultText(
			await tool.execute("pages", { pattern: "needle", path: `${url}?q=.a;${url}?q=.b;${url}?q=.b#top` }),
		);
		expect(text).toMatch(/^# https:\/\/example\.com\/data\.json \[1 of 2\]\n.*needle one/m);
		expect(text).toMatch(/^# https:\/\/example\.com\/data\.json \[2 of 2\]\n.*needle two/m);
	});

	it("names one page by every URL that redirects to it, in matches and parse issues", async () => {
		const [first, second, target] = ["old", "older", "new"].map(name => `https://example.com/${name}.ts`);
		const pages = { [target]: "needle;\nfunction ( {{{\n", "https://example.com/b.ts": "needle;\n" };
		const tool = await toolWithPages("ast_grep", pages, { [first]: target, [second]: target });
		const path = [first, second, "https://example.com/b.ts"].join(";");
		const text = resultText(await tool.execute("redirects", { pat: "needle", lang: "ts", path }));
		expect(text.match(/^# .*/gm)?.sort()).toEqual(["# https://example.com/b.ts", `# ${first}, ${second}`]);
		expect(text).toContain(`- ${first}, ${second}: parse error`);
	});

	it("finds a page's name from the spellings Windows gives its cache file", () => {
		vi.spyOn(path, "isAbsolute").mockImplementation(path.win32.isAbsolute);
		vi.spyOn(path, "relative").mockImplementation(path.win32.relative);
		vi.spyOn(path, "resolve").mockImplementation(path.win32.resolve);
		try {
			const file = "C:\\Users\\me\\url-search\\h.ts";
			const names = new Map([[file, "https://example.com/a.ts"]]);
			// Searched alone, then beside a project on another drive.
			expect(searchResultName(names, parseSearchPath(file).basePath)).toBe("https://example.com/a.ts");
			const rel = relativeSearchResultPath("D:\\repo", file);
			expect(searchResultName(names, "D:\\repo", rel)).toBe("https://example.com/a.ts");
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("ast_grep materializes URL content with the source extension", async () => {
		const { tool } = await toolWith(
			"ast_grep",
			"https://example.com/snippet.ts",
			"export function remoteNeedle() {\n\treturn 1;\n}\n",
		);
		const text = resultText(
			await tool.execute("ast-grep-url", { pat: "remoteNeedle", path: "https://example.com/snippet.ts" }),
		);
		expect(text).toContain("remoteNeedle");
		expect(text).not.toContain("Parse issues");
	});

	it.each([
		["an existing local directory named like a www. host", "www.example.com", "notes.txt"],
		["plain relative paths", "src", "notes.txt"],
	])("search prefers %s over URL materialization", async (_name, dir, file) => {
		const { tool, request } = await toolWith("grep", `https://${dir}/`, "remote body\n");
		await Bun.write(path.join(testDir, dir, file), "local needle\n");
		const target = dir === "src" ? `${dir}/${file}` : dir;
		expect(resultText(await tool.execute("search-local", { pattern: "local needle", path: target }))).toContain(
			"local needle",
		);
		expect(request).not.toHaveBeenCalled();
	});

	it("search rejects unsupported URL schemes explicitly", async () => {
		const { tool } = await toolWith("grep", "ftp://example.com/notes.txt", "remote body\n");
		await expect(
			tool.execute("search-url-ftp", { pattern: "needle", path: "ftp://example.com/notes.txt" }),
		).rejects.toThrow("Cannot search external URL");
	});
});
