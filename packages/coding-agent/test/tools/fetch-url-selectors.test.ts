import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { type ParsedReadUrlTarget, parseReadUrlTarget } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { mockFetch } from "../helpers/fetch-mock";

const url = "https://example.com/foo";
const portUrl = "https://example.com:8080/foo";
const root = "https://example.com/";
const none = { kind: "none" } as const;
const raw = { kind: "raw" } as const;

type LinePair = [start: number, end: number];
function lines([first, ...remaining]: [LinePair, ...LinePair[]], raw = false): ParsedReadUrlTarget["sel"] {
	const range = ([startLine, endLine]: LinePair) => ({ startLine, endLine });
	return { kind: "lines", ranges: [range(first), ...remaining.map(range)], raw };
}

it.each<[string, string, ParsedReadUrlTarget["sel"]]>([
	[url, url, none],
	[`${url}:raw`, url, raw],
	[`${url}:50-100`, url, lines([[50, 100]])],
	[`${url}:50+10`, url, lines([[50, 59]])],
	[`${url}:50`, url, lines([[50, 50]])],
	[`${url}:-60`, url, { kind: "tail", raw: false, count: 60 }],
	[`${url}:raw:-60`, url, { kind: "tail", raw: true, count: 60 }],
	[
		`${url}:5-10,20-30`,
		url,
		lines([
			[5, 10],
			[20, 30],
		]),
	], // #6234
	[`${url}:raw:1-120`, url, lines([[1, 120]], true)], // #6230
	[`${url}:1-120:raw`, url, lines([[1, 120]], true)],
	[`${url}:raw:17`, url, lines([[17, 17]], true)],
	[`${url}:17:raw`, url, lines([[17, 17]], true)],
	[portUrl, portUrl, none],
	[`${portUrl}:raw`, portUrl, raw],
	["https://example.com:8080", "https://example.com:8080", none],
	["http:/example.com:8080", "http://example.com:8080", none],
	["http://localhost:3000:raw", "http://localhost:3000", raw],
	["http://[::1]:8080", "http://[::1]:8080", none],
	["https://example.com:443:10-20", "https://example.com:443", lines([[10, 20]])],
	[`${url}:abc`, `${url}:abc`, none],
	[
		`${url}:5-10,:20-30:raw`,
		url,
		lines(
			[
				[5, 10],
				[20, 30],
			],
			true,
		),
	],
	[`${url}?q=a%3Ab:5-9`, `${url}?q=a%3Ab`, lines([[5, 9]])],
	[`${root}:80`, root, lines([[80, 80]])],
	["http:/example.com/foo", "http://example.com/foo", none],
	["https:/example.com/foo:50-100", url, lines([[50, 100]])],
])("parses read URL %s", (input, path, sel) => {
	expect(parseReadUrlTarget(input)).toEqual({ path, sel });
});

it("leaves filesystem paths to the local reader", () => {
	expect(parseReadUrlTarget("/etc/hosts")).toBeNull();
});

it.each(["5-10:20-30", "5-10:-30"])("rejects two range groups (%s)", selector => {
	expect(() => parseReadUrlTarget(`${url}:${selector}`)).toThrow(/range groups/);
});

describe("read URL selectors against a live server", () => {
	const servers: Bun.Server<undefined>[] = [];
	let testDir: string;
	beforeEach(() => {
		testDir = path.join(os.tmpdir(), `fetch-url-selectors-${Snowflake.next()}`);
		fs.mkdirSync(testDir, { recursive: true });
	});
	afterEach(() => {
		for (const server of servers.splice(0)) server.stop(true);
		removeSyncWithRetries(testDir);
	});

	/**
	 * Serves `/doc` (twenty lines), `/redirect` → `/doc`, a catch-all page for colon paths when `catchAll`,
	 * and 404 for everything else; records request paths.
	 */
	function serve(catchAll = false) {
		const requested: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: request => {
				const { pathname, search } = new URL(request.url);
				requested.push(decodeURIComponent(pathname) + search);
				if (pathname === "/redirect") return Response.redirect(new URL(`/doc${search}`, request.url).href);
				if (pathname === "/doc") {
					const body = Array.from({ length: 20 }, (_, i) => `L${i + 1}`).join("\n");
					return new Response(body, { headers: { "content-type": "text/plain" } });
				}
				if (catchAll && pathname.includes(":")) {
					return new Response("catch-all page", { headers: { "content-type": "text/plain" } });
				}
				return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
			},
		});
		servers.push(server);
		const origin = `http://127.0.0.1:${server.port}`;
		const artifactsDir = path.join(testDir, "artifacts");
		let nextArtifactId = 0;
		const session: ToolSession = {
			cwd: testDir,
			hasUI: false,
			getSessionFile: () => null,
			getArtifactsDir: () => artifactsDir,
			getSessionSpawns: () => null,
			allocateOutputArtifact: async () => {
				const id = String(nextArtifactId++);
				return { id, path: path.join(artifactsDir, `${id}.log`) };
			},
			settings: Settings.isolated({ "fetch.enabled": true }),
			// Remote readers never answer: only the local server is reachable.
			fetch: mockFetch((input, init) =>
				String(input).startsWith(origin) ? fetch(input, init) : new Response("unavailable", { status: 503 }),
			),
		};
		const tool = new ReadTool(session);
		const read = async (target: string) => {
			const result = await tool.execute("call", { path: target });
			return result.content.flatMap(c => (c.type === "text" ? [c.text] : [])).join("\n");
		};
		return { origin, requested, read };
	}

	it.each([
		["/doc:10-11", ["L10", "L11"], ["L1", "L20"]],
		["/doc:10-11:raw", ["L10", "L11"], ["L1", "L20"]],
		["/doc:raw:10-11", ["L10", "L11"], ["L1", "L20"]],
		["/doc:2,18-19", ["L2", "L18", "L19"], ["L10"]],
		["/doc:2,:18-19", ["L2", "L18", "L19"], ["L10"]],
		["/redirect:10-11", ["L10", "L11"], ["L1", "L20"]],
		["/redirect?q=1:10-11", ["L10", "L11"], ["L1", "L20"]],
	])("applies %s to the fetched content", async (suffix, present, absent) => {
		const { origin, requested, read } = serve();
		const text = await read(`${origin}${suffix}`);
		for (const line of present) expect(text).toContain(line);
		for (const line of absent) expect(text).not.toMatch(new RegExp(`\\b${line}\\b`));
		expect(requested.some(p => p.includes(":"))).toBe(false);
	});

	it.each(["/missing:2-3", "/missing:2-3:raw", "/missing:raw"])(
		"reports the selector-free URL's HTTP failure for %s",
		async suffix => {
			const { origin, read } = serve();
			const text = await read(`${origin}${suffix}`);
			expect(text).toContain(`URL: ${origin}/missing\n`);
			expect(text).toContain("404");
		},
	);

	it("names the literal URL when a site's catch-all page answers it", async () => {
		const { origin, read } = serve(true);
		const text = await read(`${origin}/doc:40-50`);
		expect(text).toStartWith(
			`[Read the literal URL ${origin}/doc:40-50 (selector included) because ${origin}/doc has only 20 lines]`,
		);
		expect(text).toContain("catch-all page");
	});

	it("reports the range error, not the selector-suffixed URL's 404, when the range is past the end", async () => {
		const { origin, read } = serve();
		const text = await read(`${origin}/doc:40-50`);
		expect(text).toContain("beyond end");
		expect(text).not.toContain("404");
	});
});
