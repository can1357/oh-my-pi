import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type BrowserCookie, normalizeCookieArguments } from "@oh-my-pi/pi-coding-agent/tools/browser/storage-state";
import { browserHost, disposeBrowsers, serveHtml } from "../helpers/Ucodingagen6";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-storage-state-"));
const { invoke, call } = browserHost(root);
const { server, url: pageUrl } = serveHtml(
	{ "*": "<!doctype html><title>storage fixture</title>" },
	{ "Set-Cookie": "server_cookie=from_header; Path=/; HttpOnly; SameSite=Lax" },
);
const SECRET = "cookie-secret-must-not-leak";
const IMPORTED = ["a", "b", "curl_cookie", "json_cookie", "server_cookie"];
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Opens tab `name` on the fixture page for `run`, closing it after. */
async function withTab(name: string, run: () => Promise<void>): Promise<void> {
	await invoke({ action: "open", name, url: pageUrl });
	try {
		await run();
	} finally {
		await invoke({ action: "close", name });
	}
}

afterAll(async () => {
	server.stop(true);
	await disposeBrowsers();
	await fs.rm(root, { recursive: true, force: true });
});

describe("tab.setCookies() arguments", () => {
	it("takes the array tab.cookies() returns as one argument, keeping each cookie's metadata", () => {
		const exported: BrowserCookie[] = [
			{
				name: "sid",
				value: "s3cret",
				domain: ".example.com",
				path: "/",
				expires: -1,
				httpOnly: true,
				secure: true,
				sameSite: "Lax",
			},
			{
				name: "pref",
				value: "dark",
				domain: "www.example.com",
				path: "/",
				expires: 1900000000,
				httpOnly: false,
				secure: false,
				sameSite: "None",
			},
		];
		expect(normalizeCookieArguments([exported])).toEqual(exported);
	});

	it("applies a trailing scope to every cookie of an array argument", () => {
		const scope = { url: "https://example.com/" };
		expect(
			normalizeCookieArguments([
				[
					{ name: "a", value: "1" },
					{ name: "b", value: "2" },
				],
				scope,
			]),
		).toEqual([
			{ ...scope, name: "a", value: "1" },
			{ ...scope, name: "b", value: "2" },
		]);
	});

	it("names the malformed item and field without echoing any cookie value", () => {
		let message = "";
		try {
			normalizeCookieArguments([
				[
					{ name: "ok", value: SECRET },
					{ name: "bad name", value: SECRET },
				],
			]);
		} catch (error) {
			message = errorMessage(error);
		}
		expect(message).toContain("item 1 has an invalid or missing name");
		expect(message).not.toContain(SECRET);
	});
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser cookie and storage state helpers", () => {
	it("imports cookies, round-trips storage, and restores a saved state in a fresh tab", async () => {
		const names = (cookies: { name: string }[]) => cookies.map(cookie => cookie.name);
		await withTab("state-source", async () => {
			const tab = "state-source";
			expect(await call(tab, "cookies")).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						name: "server_cookie",
						value: "from_header",
						httpOnly: true,
						path: "/",
						sameSite: "Lax",
					}),
				]),
			);
			await call(tab, "setCookies", "a=1; b=2", { url: pageUrl });
			await call(tab, "setCookies", `curl '${pageUrl}' -H 'cookie: curl_cookie=imported'`);
			await call(tab, "setCookies", JSON.stringify([{ name: "json_cookie", value: "json-imported", url: pageUrl }]));
			expect(names(await call<{ name: string }[]>(tab, "cookies"))).toEqual(expect.arrayContaining(IMPORTED));

			await call(tab, "setStorage", "local", "plain", "round-trip");
			await call(tab, "setStorage", "local", { structured: { enabled: true } });
			await call(tab, "setStorage", "session", "session-key", "session-value");
			expect(await call(tab, "storage", "local", { key: "plain" })).toBe("round-trip");
			expect(await call(tab, "storage", "local")).toMatchObject({
				plain: "round-trip",
				structured: '{"enabled":true}',
			});
			expect(await call(tab, "saveState", "saved-state.json")).toBe(path.join(root, "saved-state.json"));
		});

		await withTab("state-target", async () => {
			const tab = "state-target";
			await call(tab, "clearCookies");
			await call(tab, "clearStorage", "local");
			await call(tab, "clearStorage", "session");
			expect(await call(tab, "cookies")).toEqual([]);
			expect(await call(tab, "storage", "local")).toEqual({});

			expect(await call(tab, "loadState", "saved-state.json")).toEqual({
				loadedOrigins: [new URL(pageUrl).origin],
				skippedOrigins: [],
			});
			expect(names(await call<{ name: string }[]>(tab, "cookies"))).toEqual(expect.arrayContaining(IMPORTED));
			expect(await call(tab, "storage", "local", { key: "plain" })).toBe("round-trip");
			expect(await call(tab, "storage", "session", { key: "session-key" })).toBe("session-value");
		});
	}, 30_000);

	it("does not echo cookie values from malformed imports", async () => {
		await withTab("bad-cookie", async () => {
			const message = await call("bad-cookie", "setCookies", `[{"name":"broken","value":"${SECRET}"}`).then(
				() => "",
				errorMessage,
			);
			expect(message).toContain("malformed cookie input");
			expect(message).not.toContain(SECRET);
		});
	}, 15_000);
});
