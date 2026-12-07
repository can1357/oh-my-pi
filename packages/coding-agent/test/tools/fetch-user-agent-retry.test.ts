import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { loadPage } from "@oh-my-pi/pi-coding-agent/web/scrapers/types";

function makeSession(): ToolSession {
	const cwd = process.cwd();
	const artifactsDir = path.join(cwd, ".fetch-user-agent-retry-artifacts");
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getArtifactsDir: () => artifactsDir,
		getSessionSpawns: () => null,
		allocateOutputArtifact: async () => ({ id: "test", path: path.join(artifactsDir, `test.log`) }),
		settings: Settings.isolated({ "fetch.enabled": true }),
	};
}

const ARTICLE = `<html><head><title>Filing</title></head><body><main><h1>Quarterly report</h1>
<p>${"Revenue grew in the quarter while operating costs held steady across every segment. ".repeat(4)}</p>
</main></body></html>`;

const html = (body: string, init: ResponseInit = {}) =>
	new Response(body, { ...init, headers: { "content-type": "text/html", ...init.headers } });
const jsChallenge = () => html('<html><body><input name="js_challenge"/></body></html>');
const cloudflareChallenge = () =>
	html("<html><head><title>Just a moment...</title></head></html>", {
		status: 403,
		headers: { "cf-mitigated": "challenge" },
	});
const refused = () => new Response("Forbidden", { status: 403 });
const unreachable = () => Promise.withResolvers<Response>().promise;
const isCurl = (request: Request) => request.headers.get("user-agent")?.startsWith("curl/") ?? false;

describe("read URL refused for one user agent", () => {
	const servers: Bun.Server<undefined>[] = [];
	afterEach(() => {
		for (const server of servers.splice(0)) server.stop(true);
	});

	function serve(fetch: (request: Request, server: Bun.Server<undefined>) => Response | Promise<Response>) {
		const server = Bun.serve({ port: 0, fetch });
		servers.push(server);
		return `http://127.0.0.1:${server.port}`;
	}

	it.each([
		[
			"a bare 403 page that names no bot check",
			() =>
				html("<html><head><title>403 Forbidden</title></head><body><h1>403 Forbidden</h1></body></html>", {
					status: 403,
				}),
		],
		[
			"a 200 challenge page",
			() => html('<html><body><form><input name="js_challenge" value="1"/></form></body></html>'),
		],
		// The next user agent is tried before waiting out a 429's Retry-After.
		[
			"a 429 with a long Retry-After",
			() => new Response("Too Many Requests", { status: 429, headers: { "retry-after": "10" } }),
		],
	])("reads the page from the next user agent when curl gets %s", async (_name, refusal) => {
		const base = serve(request => (isCurl(request) ? refusal() : html(ARTICLE)));
		const started = performance.now();
		const result = await new ReadTool(makeSession()).execute("call", { path: `${base}/filing.htm` });

		expect(["failed", "blocked"]).not.toContain(result.details?.method);
		expect(result.content.find(block => block.type === "text")?.text).toContain("Revenue grew in the quarter");
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	it("still tries the last user agent when the one after curl's challenge gets an error page", async () => {
		const base = serve(request => {
			if (isCurl(request)) return jsChallenge();
			if (request.headers.get("user-agent")?.includes("TextBot")) return new Response("Not Found", { status: 404 });
			return html(ARTICLE);
		});
		const result = await loadPage(`${base}/filing.htm`);
		expect(result.ok).toBe(true);
		expect(result.content).toContain("Revenue grew in the quarter");
	});

	it.each([
		{
			wall: jsChallenge,
			later: "fail to connect",
			refuse: unreachable,
			stop: true,
			blockedBy: "JavaScript challenge",
			status: 200,
		},
		{
			wall: jsChallenge,
			later: "are refused",
			refuse: refused,
			stop: false,
			blockedBy: "JavaScript challenge",
			status: 200,
		},
		{
			wall: cloudflareChallenge,
			later: "are refused",
			refuse: refused,
			stop: false,
			blockedBy: "Cloudflare",
			status: 403,
		},
	])(
		"keeps curl's $blockedBy wall, never ok, when later user agents $later",
		async ({ wall, refuse, stop, blockedBy, status }) => {
			const url = `${serve((request, server) => {
				if (isCurl(request)) return wall();
				if (stop) server.stop(true);
				return refuse();
			})}/canonical`;
			expect(await loadPage(url)).toMatchObject({ blockedBy, ok: false, finalUrl: url, status });
		},
	);

	it("sends a caller's own User-Agent once instead of repeating a refused request, whatever its spelling", async () => {
		const agents: (string | null)[] = [];
		const base = serve(request => {
			agents.push(request.headers.get("user-agent"));
			return new Response("Access denied by bot detection", { status: 403 });
		});
		for (const name of ["User-Agent", "user-agent"]) {
			expect(await loadPage(`${base}/api`, { headers: { [name]: "omp/test" } })).toMatchObject({
				ok: false,
				status: 403,
			});
		}
		expect(agents).toEqual(["omp/test", "omp/test"]);
	});

	it("still retries a caller's own User-Agent after a transport error", async () => {
		const agents: (string | null)[] = [];
		const base = serve(request => {
			agents.push(request.headers.get("user-agent"));
			// The first request never answers, so loadPage's own timeout ends it.
			return agents.length === 1
				? unreachable()
				: new Response("recovered", { headers: { "content-type": "text/plain" } });
		});
		const result = await loadPage(`${base}/api`, { headers: { "User-Agent": "omp/test" }, timeout: 0.2 });
		expect(result).toMatchObject({ ok: true, content: "recovered" });
		expect(agents).toEqual(["omp/test", "omp/test"]);
	});
});
