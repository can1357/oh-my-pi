import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthCredential } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { KimiProvider, searchKimi } from "@oh-my-pi/pi-coding-agent/web/search/providers/kimi";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { isolateEnv } from "../helpers/Ucodingagen6";

isolateEnv([
	"MOONSHOT_SEARCH_API_KEY",
	"KIMI_SEARCH_API_KEY",
	"MOONSHOT_API_KEY",
	"KIMI_API_KEY",
	"KIMI_CODE_GLOBAL_API_KEY",
]);

/** Runs `run` against a fresh on-disk auth storage holding `credentials`. */
async function withAuthStorage<T>(
	credentials: Record<string, AuthCredential>,
	run: (authStorage: AuthStorage) => Promise<T>,
): Promise<T> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "web-search-kimi-auth-"));
	const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
	try {
		for (const provider in credentials) await authStorage.credentials.set(provider, credentials[provider]);
		return await run(authStorage);
	} finally {
		authStorage.close();
		await removeWithRetries(dir);
	}
}

/** A search endpoint answering no results, recording each request's URL, Authorization header and body. */
function recordingFetch() {
	const requests: { url: string; auth: string | null; body: { text_query?: string } }[] = [];
	const fetch: FetchImpl = (url, init) => {
		requests.push({
			url: String(url),
			auth: new Headers(init?.headers).get("Authorization"),
			body: JSON.parse(String(init?.body)),
		});
		return Promise.resolve(Response.json({ search_results: [] }));
	};
	return { fetch, requests };
}

const MOONSHOT: Record<string, AuthCredential> = {
	moonshot: { type: "api_key", key: "moonshot-open-platform-key" },
};
const KIMI_CODE: Record<string, AuthCredential> = {
	"kimi-code": { type: "api_key", key: "kimi-code-console-key" },
};

describe("KimiProvider availability", () => {
	it.each<[string, Record<string, AuthCredential>, Record<string, string>, boolean]>([
		// A Moonshot Open Platform key is a different credential system than the Kimi Code search endpoint (#5762).
		["a stored moonshot Open Platform credential", MOONSHOT, {}, false],
		["a stored kimi-code credential", KIMI_CODE, {}, true],
		["the explicit search-key env override", {}, { MOONSHOT_SEARCH_API_KEY: "kimi-code-console-key" }, true],
	])("for %s is %p", async (_name, credentials, env, expected) => {
		Object.assign(process.env, env);
		expect(await withAuthStorage(credentials, async auth => new KimiProvider().isAvailable(auth))).toBe(expected);
	});
});

describe("searchKimi credential resolution", () => {
	const MAINLAND = "https://api.kimi.com/coding/v1/search";
	const GLOBAL = "https://api.kimi.ai/coding/v1/search";

	it.each<[string, Record<string, AuthCredential>, Record<string, string>, string, string]>([
		["a stored kimi-code credential", KIMI_CODE, {}, MAINLAND, "kimi-code-console-key"],
		[
			"a stored kimi-code-global API key",
			{ "kimi-code-global": { type: "api_key", key: "global-kimi-code-console-key" } },
			{},
			GLOBAL,
			"global-kimi-code-console-key",
		],
		[
			"a stored kimi-code-global OAuth login",
			{
				"kimi-code-global": {
					type: "oauth",
					access: "global-kimi-code-access-token",
					refresh: "global-kimi-code-refresh-token",
					expires: Date.now() + 60 * 60_000,
				},
			},
			{},
			GLOBAL,
			"global-kimi-code-access-token",
		],
		[
			"a global env credential",
			{},
			{ KIMI_CODE_GLOBAL_API_KEY: "global-kimi-code-env-key" },
			GLOBAL,
			"global-kimi-code-env-key",
		],
		[
			"the China env credential",
			{},
			{ KIMI_API_KEY: "mainland-kimi-code-env-key" },
			MAINLAND,
			"mainland-kimi-code-env-key",
		],
	])("routes %s to its Kimi Code search endpoint", async (_name, credentials, env, url, token) => {
		Object.assign(process.env, env);
		const { fetch, requests } = recordingFetch();
		await withAuthStorage(credentials, async authStorage => {
			expect((await searchKimi({ query: "kimi docs", authStorage, fetch })).provider).toBe("kimi");
		});
		expect(requests).toMatchObject([{ url, auth: `Bearer ${token}` }]);
	});

	it("ignores a stored moonshot credential and reports missing Kimi Code credentials", async () => {
		const { fetch, requests } = recordingFetch();
		await withAuthStorage(MOONSHOT, async authStorage => {
			await expect(searchKimi({ query: "kimi docs", authStorage, fetch })).rejects.toThrow(/Kimi Code/);
		});
		expect(requests).toEqual([]);
	});
});

describe("searchKimi query directives", () => {
	it("rebuilds directive queries with Bing-style operators and drops date directives", async () => {
		process.env.KIMI_SEARCH_API_KEY = "test-key";
		const { fetch, requests } = recordingFetch();
		await withAuthStorage({}, authStorage =>
			searchKimi({
				query: 'site:github.com intitle:changelog filetype:md after:2024-01-01 "bun runtime" -deprecated',
				authStorage,
				fetch,
			}),
		);
		const sent = requests[0]?.body.text_query ?? "";
		for (const part of ["site:github.com", "intitle:changelog", "filetype:md", '"bun runtime"', "-deprecated"]) {
			expect(sent).toContain(part);
		}
		expect(sent).not.toContain("after:");
	});
});
