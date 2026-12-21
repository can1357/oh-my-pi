import { describe, expect, spyOn, test } from "bun:test";
import { fetchGeminiModels } from "@oh-my-pi/pi-catalog/discovery/gemini";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models";
import {
	type ListCredentialScheme,
	listRequestCredentials,
	withCredentialHeaders,
} from "@oh-my-pi/pi-catalog/provider-models/list-credentials";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const SCHEMES: readonly ListCredentialScheme[] = ["bearer", "x-api-key", "anthropic", "x-goog-api-key"];

/**
 * The scheme each built-in provider's own list fetcher uses: a bearer, except
 * `buildAnthropicDiscoveryHeaders` (Anthropic and the Anthropic-shaped Cloudflare
 * AI Gateway), `fetchGeminiModels` (Google's native list) and Umans' `/models/info`.
 */
const NON_BEARER_LIST_SCHEMES: Readonly<Record<string, ListCredentialScheme>> = {
	anthropic: "anthropic",
	"cloudflare-ai-gateway": "anthropic",
	google: "x-goog-api-key",
	umans: "x-api-key",
};
const listCredentialScheme = (providerId: string): ListCredentialScheme =>
	NON_BEARER_LIST_SCHEMES[providerId] ?? "bearer";

describe("listRequestCredentials", () => {
	test("a bearer key rides in the authorization header", () => {
		expect(listRequestCredentials("bearer", "sk-1")).toEqual({ headers: { authorization: "Bearer sk-1" } });
	});

	test("an x-api-key key rides in the x-api-key header alone", () => {
		expect(listRequestCredentials("x-api-key", "sk-1")).toEqual({ headers: { "x-api-key": "sk-1" } });
	});

	test("an Anthropic API key rides in x-api-key and an Anthropic OAuth token as a bearer", () => {
		const anthropicToken = "sk-ant-api03-key";
		expect(listRequestCredentials("anthropic", anthropicToken)).toEqual({
			headers: { "x-api-key": anthropicToken },
		});
		expect(listRequestCredentials("anthropic", "sk-ant-oat01-token")).toEqual({
			headers: { authorization: "Bearer sk-ant-oat01-token" },
		});
	});

	test("an x-goog-api-key key rides in the x-goog-api-key header alone", () => {
		expect(listRequestCredentials("x-goog-api-key", "AIza-1")).toEqual({ headers: { "x-goog-api-key": "AIza-1" } });
	});

	test("no key, or an empty one, carries nothing under any scheme", () => {
		for (const scheme of SCHEMES) {
			expect(listRequestCredentials(scheme, undefined)).toEqual({ headers: {} });
			expect(listRequestCredentials(scheme, "")).toEqual({ headers: {} });
		}
	});
});

describe("withCredentialHeaders", () => {
	test("a credential header replaces a same-named header of any case and keeps the rest", () => {
		expect(
			withCredentialHeaders(
				{ Authorization: "Bearer configured", "X-Team": "a" },
				listRequestCredentials("bearer", "sk-1").headers,
			),
		).toEqual({ "X-Team": "a", authorization: "Bearer sk-1" });
	});

	test("without credentials the headers pass through unchanged", () => {
		expect(withCredentialHeaders({ Authorization: "Bearer configured" }, {})).toEqual({
			Authorization: "Bearer configured",
		});
		expect(withCredentialHeaders(undefined, { "x-api-key": "k" })).toEqual({ "x-api-key": "k" });
	});
});

describe("each built-in provider's list fetcher", () => {
	describe("agrees with the request each built-in provider's own fetcher sends", () => {
		const KEY = "lsk-7f3a9c41e2";
		// Fetchers that bypass the injected fetch (Cursor's own transport), carry the
		// key outside the request's headers and query (Devin's body), or read the
		// workspace (GitLab Duo's git remote, Factory's account scope).
		const NOT_DRIVEN: Record<string, true> = {
			cursor: true,
			devin: true,
			"gitlab-duo-agent": true,
			"factory-droid": true,
		};
		// Copilot first asks GitHub for the account's API endpoint with `token` auth
		// (wire/github-copilot.ts); that probe is not the list request.
		const NOT_LIST_REQUESTS: Record<string, true> = { "https://api.github.com/copilot_internal/user": true };

		type Sent = { url: URL; headers: Headers };
		/** Where a request carries KEY: lowercase header names, and query parameters, so a key in a URL is caught. */
		type Carried = { headers: Record<string, string>; query: Record<string, string> };

		/** The parts of `request` that carry KEY. */
		function carried(request: Sent): Carried {
			const headers: Record<string, string> = {};
			for (const [name, value] of request.headers) if (value.includes(KEY)) headers[name] = value;
			const query: Record<string, string> = {};
			for (const [name, value] of request.url.searchParams) if (value.includes(KEY)) query[name] = value;
			return { headers, query };
		}

		/** A fetch that records each request into `sent` and answers each with `answer(n)`, n counting from 0. */
		function recordingFetch(sent: Sent[], answer: (n: number) => unknown): FetchImpl {
			return (async (input: string | URL | Request, init?: RequestInit) => {
				const request = input instanceof Request ? input : undefined;
				sent.push({
					url: new URL(request ? request.url : String(input)),
					headers: new Headers(init?.headers ?? request?.headers),
				});
				return Response.json(answer(sent.length - 1));
			}) as FetchImpl;
		}

		/** Every request `providerId`'s own list fetcher sends, the list probes excepted. */
		async function allSentBy(providerId: string): Promise<Sent[]> {
			const descriptor = PROVIDER_DESCRIPTORS.find(entry => entry.providerId === providerId);
			if (!descriptor) throw new Error(`no descriptor for ${providerId}`);
			const sent: Sent[] = [];
			const stub = recordingFetch(sent, () => ({ data: [], models: [] }));
			// Every request lands here, the injected fetch's and any the fetcher makes on the global one.
			const spy = spyOn(globalThis, "fetch").mockImplementation(stub as typeof fetch);
			try {
				const options = descriptor.createModelManagerOptions({ apiKey: KEY, fetch: stub, authenticated: true });
				await options.fetchDynamicModels?.().catch(() => null);
			} finally {
				spy.mockRestore();
			}
			return sent.filter(request => !NOT_LIST_REQUESTS[request.url.href]);
		}

		/** The requests carrying KEY that `providerId`'s own list fetcher sends. */
		async function sentBy(providerId: string): Promise<Sent[]> {
			return (await allSentBy(providerId)).filter(request => {
				const parts = carried(request);
				return Object.keys(parts.headers).length > 0 || Object.keys(parts.query).length > 0;
			});
		}

		test("every driven provider's key-bearing list requests carry it as its scheme says", async () => {
			const covered: string[] = [];
			for (const descriptor of PROVIDER_DESCRIPTORS) {
				if (NOT_DRIVEN[descriptor.providerId]) continue;
				const requests = await sentBy(descriptor.providerId);
				if (requests.length === 0) continue;
				covered.push(descriptor.providerId);
				const expected = listRequestCredentials(listCredentialScheme(descriptor.providerId), KEY);
				for (const request of requests) {
					expect({ provider: descriptor.providerId, url: request.url.pathname, ...carried(request) }).toEqual({
						provider: descriptor.providerId,
						url: request.url.pathname,
						headers: expected.headers,
						query: {},
					});
				}
			}
			// Control: the drive reached the fetchers of every scheme, so an empty sweep cannot pass.
			expect(covered).toEqual(
				expect.arrayContaining(["anthropic", "cloudflare-ai-gateway", "google", "umans", "openai", "openrouter"]),
			);
		}, 120_000);

		test("no list URL carries a key", async () => {
			// (a) The built-in provider, driven through its descriptor as the sweep drives it.
			const builtIn = await allSentBy("google");
			// (b) A `google-generative-ai` models.yml entry, as `discoverGeminiModelsList` lists it; a
			// second page shows a page token's request carries the key the same way.
			const entry: Sent[] = [];
			const models = await fetchGeminiModels({
				apiKey: KEY,
				baseUrl: "https://gateway.example/gem/v1beta",
				headers: { "x-litellm-tags": "account:a" },
				fetch: recordingFetch(entry, n => (n === 0 ? { models: [], nextPageToken: "page-2" } : { models: [] })),
				redirected: true,
			});
			// Control: both fetchers sent their list requests, so an empty set of requests cannot pass.
			expect(builtIn.map(request => request.url.origin)).toEqual(["https://generativelanguage.googleapis.com"]);
			expect(models).toEqual([]);
			expect(entry.map(request => `${request.url.origin}${request.url.pathname}`)).toEqual([
				"https://gateway.example/gem/v1beta/models",
				"https://gateway.example/gem/v1beta/models",
			]);
			expect(entry[1]?.url.searchParams.get("pageToken")).toBe("page-2");
			for (const request of [...builtIn, ...entry]) {
				expect({ url: request.url.href.includes(KEY), ...carried(request) }).toEqual({
					url: false,
					headers: { "x-goog-api-key": KEY },
					query: {},
				});
			}
			for (const request of entry) expect(request.headers.get("x-litellm-tags")).toBe("account:a");
		});
	});
});
