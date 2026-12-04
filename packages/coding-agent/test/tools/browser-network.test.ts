import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { browserHost, disposeBrowsers, valueOf } from "../helpers/Ucodingagen6";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const cors = { "access-control-allow-origin": "*" };
const server = Bun.serve({
	port: 0,
	fetch(request) {
		switch (new URL(request.url).pathname) {
			case "/api":
				return Response.json({ source: "fixture" }, { headers: cors });
			case "/text":
				return new Response("response body", { headers: { "content-type": "text/plain", ...cors } });
			case "/graphql":
				return new Response(JSON.stringify({ data: { viewer: "fixture" } }), {
					headers: { "content-type": "application/graphql", ...cors },
				});
			case "/ndjson":
				return new Response('{"n":1}\n{"n":"é"}\n', {
					headers: { "content-type": "application/x-ndjson", ...cors },
				});
			case "/vendor":
				return new Response('{"kind":"vendor"}', {
					headers: { "content-type": "application/vnd.example; charset=utf-8", ...cors },
				});
			case "/utf16":
				return new Response(Uint8Array.from([123, 0, 125, 0]), {
					headers: { "content-type": "application/vnd.example; charset=utf-16le", ...cors },
				});
			case "/protobuf":
				return new Response(Uint8Array.from([10, 3, 97, 98, 99]), {
					headers: { "content-type": "application/x-protobuf", ...cors },
				});
			case "/mislabelled":
				return new Response(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]), {
					headers: { "content-type": "image/png; charset=utf-8", ...cors },
				});
			case "/image":
				return new Response(Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]), {
					headers: { "content-type": "image/png", ...cors },
				});
			default:
				return new Response("<!doctype html><title>network fixture</title>", {
					headers: { "content-type": "text/html" },
				});
		}
	},
});
const baseUrl = `http://127.0.0.1:${server.port}`;
const harPath = path.join(os.tmpdir(), `omp-browser-network-${process.pid}-${Date.now()}.har`);
const FETCH_API = `return await tab.evaluate(async url => await (await fetch(url)).json(), ${JSON.stringify(`${baseUrl}/api`)})`;
const fetchAll = (urls: string[]) =>
	`await tab.evaluate(async urls => { for (const url of urls) await fetch(url); }, ${JSON.stringify(urls)});`;

/** Run code that leaves the page's CDP session unable to answer `Fetch.disable`. */
const STALL_FETCH_DISABLE = `const client = page._client();
const send = client.send.bind(client);
client.send = (method, ...args) => (method === "Fetch.disable" ? Promise.withResolvers().promise : send(method, ...args));`;

/** A fresh host with tab `name` open on the fixture page. */
async function openTab(name: string, extra: object = {}) {
	const host = browserHost();
	await host.invoke({ action: "open", name, url: `${baseUrl}/`, ...extra });
	return host;
}

afterAll(async () => {
	await disposeBrowsers();
	server.stop(true);
	await fs.rm(harPath, { force: true });
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser network helpers", () => {
	test("persists cooperative routes across runs and removes them with unroute", async () => {
		const { run, call } = await openTab("routes");
		await call("routes", "route", "**/api", { body: { source: "route" } });
		expect(await run("routes", FETCH_API)).toEqual({ source: "route" });

		const intercepted = `let seen = 0;
await page.setRequestInterception(true);
page.on("request", async request => {
  if (request.url().endsWith("/api")) seen += 1;
  if (!request.isInterceptResolutionHandled()) await request.continue({}, 5);
});
const body = await tab.evaluate(async url => await (await fetch(url)).json(), ${JSON.stringify(`${baseUrl}/api`)});
return { body, seen };`;
		expect(await run("routes", intercepted)).toEqual({ body: { source: "route" }, seen: 1 });

		await call("routes", "unroute", "**/api");
		expect(await run("routes", FETCH_API)).toEqual({ source: "fixture" });
	});

	test("limits abort routes by resource type", async () => {
		const { run, call } = await openTab("resource-route");
		await call("resource-route", "route", "**/image", { abort: true, resourceType: "image" });
		const code = `return await tab.evaluate(async url => {
  const fetched = await fetch(url).then(response => response.status);
  const image = await new Promise(resolve => {
    const element = new Image();
    element.onload = () => resolve("loaded");
    element.onerror = () => resolve("blocked");
    element.src = url;
  });
  return { fetched, image };
}, ${JSON.stringify(`${baseUrl}/image`)})`;
		expect(await run("resource-route", code)).toEqual({ fetched: 200, image: "blocked" });
	});

	test("filters request logs, loads response bodies, and writes matching HAR entries", async () => {
		const { run, call } = await openTab("log");
		await call("log", "clearRequests");
		await run("log", fetchAll([`${baseUrl}/text`, `${baseUrl}/missing`]));
		const successful = await call<{ id: string; url: string; status: number }[]>("log", "requests", {
			status: "2xx",
		});
		const textRequest = successful.find(request => request.url.endsWith("/text"));
		expect(textRequest?.status).toBe(200);
		expect((await call<{ body?: unknown }>("log", "request", textRequest!.id)).body).toBe("response body");

		await call("log", "harStart", { content: "text" });
		await run("log", fetchAll([`${baseUrl}/text?har=1`, `${baseUrl}/api?har=2`]));
		expect(await call("log", "harStop", { path: harPath })).toBe(harPath);
		const har = JSON.parse(await Bun.file(harPath).text()) as { log: { entries: unknown[] } };
		expect(har.log.entries).toHaveLength(2);
	});

	test("reads bodies of text types and of a declared charset as text, binary bodies as base64", async () => {
		const { run, call } = await openTab("bodies");
		await call("bodies", "clearRequests");
		const paths = ["/graphql", "/ndjson", "/vendor", "/utf16", "/protobuf", "/mislabelled"];
		await run("bodies", fetchAll(paths.map(pathname => `${baseUrl}${pathname}`)));
		const logged = await call<{ id: string; url: string }[]>("bodies", "requests");
		const bodies: Record<string, unknown> = {};
		for (const pathname of paths) {
			const record = logged.find(request => request.url.endsWith(pathname));
			bodies[pathname] = (await call<{ body?: unknown }>("bodies", "request", record!.id)).body;
		}
		expect(bodies).toEqual({
			"/graphql": '{"data":{"viewer":"fixture"}}',
			"/ndjson": '{"n":1}\n{"n":"é"}\n',
			"/vendor": '{"kind":"vendor"}',
			"/utf16": "{}",
			"/protobuf": { base64: Buffer.from([10, 3, 97, 98, 99]).toString("base64") },
			"/mislabelled": { base64: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") },
		});
	});

	test("enforces allowed_domains and logs blocked cross-host fetches", async () => {
		const { run, call } = await openTab("allowlist", { allowed_domains: ["127.0.0.1"] });
		const code = `return await tab.evaluate(async urls => {
  const allowed = await fetch(urls.allowed).then(response => response.text());
  const blocked = await fetch(urls.blocked).then(() => false, () => true);
  return { allowed, blocked };
}, ${JSON.stringify({ allowed: `${baseUrl}/text`, blocked: `http://localhost:${server.port}/text` })})`;
		expect(await run("allowlist", code)).toEqual({ allowed: "response body", blocked: true });
		expect(await call("allowlist", "allowedDomains")).toEqual(["127.0.0.1"]);
		const blocked = await call<{ failureText?: string }[]>("allowlist", "requests", { filter: "localhost" });
		expect(blocked.some(request => request.failureText === "blocked by allowed_domains")).toBe(true);
	});

	test("keeps a run's result when interception cannot be reset, touched or not", async () => {
		const { run, invoke } = await openTab("stuck-interception");
		expect(await run("stuck-interception", `${STALL_FETCH_DISABLE}\nreturn "done";`)).toBe("done");

		const completed = await invoke({
			action: "run",
			name: "stuck-interception",
			code: `await page.setRequestInterception(true);\n${STALL_FETCH_DISABLE}\nreturn "done";`,
		});
		expect(valueOf(completed)).toBe("done");
		// The result arrives with the reattach and what it reset, not in place of them.
		const notes = completed.content.flatMap(block => (block.type === "text" ? [block.text] : []));
		expect(
			notes.some(
				note =>
					note.includes("interception could not be reset after this run") &&
					note.includes("reattached to a new worker") &&
					note.includes("tab.route routes"),
			),
		).toBe(true);
		expect(await run("stuck-interception", FETCH_API)).toEqual({ source: "fixture" });
	});

	test("keeps a failed run's own error when its interception cannot be reset", async () => {
		const { run, invoke } = await openTab("failed-stuck-interception");
		// Before: the cleanup failure replaced the run's error.
		const failure = await invoke({
			action: "run",
			name: "failed-stuck-interception",
			code: `await page.setRequestInterception(true);\n${STALL_FETCH_DISABLE}\nthrow new Error("PRIMARY");`,
		}).catch((error: unknown) => error);
		const message = failure instanceof Error ? failure.message : "";
		expect(message).toStartWith("PRIMARY");
		expect(message).toContain(
			"Browser request interception could not be reset after this run; the tab was reattached",
		);
		expect(await run("failed-stuck-interception", `return "next";`)).toBe("next");
	});

	test("keeps Authorization values out of the tool result for listed and detailed requests", async () => {
		const { invoke } = browserHost();
		const token = "synthetic-19582-token";
		await invoke({ action: "open", name: "auth", url: `${baseUrl}/` });
		await invoke({ action: "call", name: "auth", chain: [{ method: "clearRequests", args: [] }] });
		await invoke({
			action: "run",
			name: "auth",
			code: `await tab.evaluate(async url => { await fetch(url, { headers: { Authorization: ${JSON.stringify(token)} } }); }, ${JSON.stringify(`${baseUrl}/api`)});`,
		});
		const listing = await invoke({ action: "call", name: "auth", chain: [{ method: "requests", args: [] }] });
		expect(JSON.stringify(listing)).not.toContain(token);
		const record = (valueOf(listing) as Array<{ id: string; url: string }>).find(request =>
			request.url.endsWith("/api"),
		);
		expect(record).toBeDefined();
		const detail = await invoke({ action: "call", name: "auth", chain: [{ method: "request", args: [record!.id] }] });
		expect(JSON.stringify(detail)).not.toContain(token);
	});
});
