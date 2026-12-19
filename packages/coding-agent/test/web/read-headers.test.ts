import { expect, it } from "bun:test";
import { readUrl } from "@oh-my-pi/pi-coding-agent/web/read";

function serve(handler: (request: Request) => Response | Promise<Response>): Bun.Server<undefined> {
	return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
}

function redirect(location: string): Response {
	return new Response(null, { status: 302, headers: { location } });
}

const ARTICLE =
	"<html><head><title>Filing</title></head><body><main><h1>Quarterly report</h1>" +
	"<p>Revenue grew in the quarter while operating costs held steady across every segment. ".repeat(4) +
	"</p></main></body></html>";
const CHALLENGE = '<html><body><form><input name="js_challenge" value="1"/></form></body></html>';
const PROSE = "Neural networks are not just another classifier; they change how software is written. ".repeat(3);

it("keeps a caller header sharing a backend header name on a direct page redirect to another origin", async () => {
	const seenTokens: (string | null)[] = [];
	using outside = serve(request => {
		seenTokens.push(request.headers.get("x-proxy-token"));
		return new Response(ARTICLE, { headers: { "content-type": "text/html" } });
	});
	using server = serve(() => redirect(outside.url.href));
	const output = await readUrl(new URL("/page", server.url).href, {
		fetch: (input, init) => fetch(input, init),
		headers: [{ name: "x-proxy-token", value: "caller-secret" }],
		remote: [
			{
				kind: "jina",
				baseUrl: "https://r.jina.invalid",
				headers: [{ name: "x-proxy-token", value: "backend-secret" }],
			},
		],
	});
	expect(output.content).toContain("Revenue grew");
	// The page step carries the caller's own header, not the backend's, so the
	// backend's origin scoping must not strip it on the cross-origin redirect.
	// (Later probe steps to the same final URL carry no caller headers, so the
	// redirect hop is the first outside hit.)
	expect(seenTokens[0]).toBe("caller-secret");
});

it("still drops a backend header on a cross-origin redirect from a remote reader step", async () => {
	let seen: string | null | undefined;
	using outside = serve(request => {
		seen = request.headers.get("x-proxy-token");
		return new Response(`Title: Post\n\nMarkdown Content:\n# Heading\n\n${PROSE}`, {
			headers: { "content-type": "text/plain" },
		});
	});
	using remoteServer = serve(() => redirect(outside.url.href));
	using pageServer = serve(() => new Response(CHALLENGE, { headers: { "content-type": "text/html" } }));
	const output = await readUrl(new URL("/post", pageServer.url).href, {
		fetch: (input, init) => fetch(input, init),
		remote: [
			{
				kind: "jina",
				baseUrl: remoteServer.url.origin,
				headers: [{ name: "x-proxy-token", value: "backend-secret" }],
			},
		],
	});
	expect(output.strategy).toBe("jina");
	expect(output.content).toContain("Neural networks");
	expect(seen).toBeNull();
});

it("still drops a backend header on a cross-origin redirect from the YouTube Parallel site step", async () => {
	let seen: string | null | undefined;
	using outside = serve(request => {
		seen = request.headers.get("x-proxy-token");
		return Response.json({
			results: [{ url: "https://www.youtube.com/watch?v=abcdefghijk", excerpts: [PROSE] }],
		});
	});
	using remoteServer = serve(() => redirect(outside.url.href));
	const output = await readUrl("https://www.youtube.com/watch?v=abcdefghijk", {
		fetch: (input, init) => fetch(input, init),
		remote: [
			{
				kind: "parallel",
				apiKey: "parallel-token",
				baseUrl: remoteServer.url.origin,
				headers: [{ name: "x-proxy-token", value: "backend-secret" }],
			},
		],
	});
	expect(output.strategy).toBe("parallel");
	expect(output.content).toContain("Neural networks");
	expect(seen).toBeNull();
});
