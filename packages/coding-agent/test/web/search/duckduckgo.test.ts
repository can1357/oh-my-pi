import { afterAll, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { localeToKl, searchDuckDuckGo } from "@oh-my-pi/pi-coding-agent/web/search/providers/duckduckgo";
import { parseSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search/query";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
const duckDuckGoModel = modelRegistry.find("web", "duckduckgo")!;

afterAll(() => {
	authStorage.close();
});

describe("localeToKl", () => {
	it.each([
		// Standard region-qualified locales.
		["de-de", "de-de"],
		["fr-fr", "fr-fr"],
		["en-us", "us-en"],
		["pt-br", "br-pt"],
		["zh-cn", "cn-zh"],
		// Provider-specific DDG codes.
		["en-gb", "uk-en"],
		["ja-jp", "jp-jp"],
		["ko-kr", "kr-kr"],
		["zh-hk", "hk-tzh"],
		["zh-tw", "tw-tzh"],
		// Case and underscore normalization.
		["EN_US", "us-en"],
		["De-DE", "de-de"],
		// Unsupported, language-only, empty, or malformed.
		[undefined, undefined],
		["de", undefined],
		["en", undefined],
		["en-jp", undefined],
		["zz-zz", undefined],
		["english", undefined],
		["", undefined],
	])("maps %p to %p", (locale, kl) => {
		expect(localeToKl(locale)).toBe(kl);
	});
});

describe("searchDuckDuckGo kl parameter (integration)", () => {
	async function effectiveForm(query: string, withParsedQuery = true): Promise<URLSearchParams> {
		let body: string | undefined;
		const fetch: FetchImpl = async (_input, init) => {
			body = init?.body as string;
			return new Response("<html><body></body></html>", { status: 200, headers: { "Content-Type": "text/html" } });
		};
		await searchDuckDuckGo({
			query,
			parsedQuery: withParsedQuery ? parseSearchQuery(query) : undefined,
			systemPrompt: "",
			authStorage,
			model: duckDuckGoModel,
			modelRegistry,
			fetch,
		});
		return new URLSearchParams(body ?? "");
	}

	it.each([
		{ query: "weather lang:de-de", parsed: true, kl: "de-de" },
		{ query: "weather lang:fr-fr", parsed: true, kl: "fr-fr" },
		// No lang: directive falls back to us-en.
		{ query: "weather", parsed: true, kl: "us-en" },
		// A direct call without parsedQuery parses lang: from the raw query.
		{ query: "weather lang:de-de", parsed: false, kl: "de-de" },
	])("sends kl=$kl for $query (pre-parsed: $parsed)", async ({ query, parsed, kl }) => {
		const form = await effectiveForm(query, parsed);
		expect(form.get("q")).toBe("weather");
		expect(form.get("kl")).toBe(kl);
	});
});
