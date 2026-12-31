/** URL patterns as `tab.waitForUrl`, `tab.waitForResponse` and `tab.requests()` read them: a string with `*` is a glob, any other a substring. */
import { describe, expect, it } from "bun:test";
import { parseUrlPattern } from "@oh-my-pi/pi-coding-agent/tools/browser/navigation";
import {
	listRequests,
	matchesRequest,
	toPublicRecord,
	urlMatcher,
} from "@oh-my-pi/pi-coding-agent/tools/browser/network";

const PAGE_URL = "https://www.stardoll.com/en/starplaza.php";

function request(
	url: string,
	headers: { requestHeaders?: Record<string, string>; responseHeaders?: Record<string, string> } = {},
) {
	return {
		id: "1",
		seq: 1,
		ts: 0,
		method: "GET",
		url,
		resourceType: "xhr",
		requestHeaders: {},
		sizes: {},
		...headers,
	};
}

describe("browser URL patterns", () => {
	// A ** glob never occurs in the URL as text, so a substring test waited out its whole timeout.
	it.each([
		["**/starplaza.php", PAGE_URL, true],
		["**/starplaza.php", `${PAGE_URL}?tab=sale`, false],
		["https://*.stardoll.com/en/*", PAGE_URL, true],
		["https://*.stardoll.com/*/x", PAGE_URL, false],
		["https://*.stardoll.com/*", PAGE_URL, true],
		["*sort=X*", "http://h/p?sort=X&page=1", true],
		["*sort=Y*", "http://h/p?sort=X&page=1", false],
		["starplaza", PAGE_URL, true],
		["/en/user/", PAGE_URL, false],
	])("%p matches %p: %p", (pattern, url, expected) => {
		expect(urlMatcher(parseUrlPattern(pattern))(url)).toBe(expected);
	});

	it("keeps a global RegExp stateless across tests and refuses a predicate before anything waits", () => {
		const matches = urlMatcher(parseUrlPattern(/plaza/g));
		expect([matches(PAGE_URL), matches(PAGE_URL)]).toEqual([true, true]);
		expect(() => parseUrlPattern((url: string) => url.includes("x"))).toThrow(/not a function/);
	});

	it("filters the request log with the same glob rule", () => {
		const record = request("https://www.stardoll.com/en/com/user/photoContest.php");
		expect(matchesRequest(record, { filter: "**/photoContest.php" })).toBe(true);
		expect(matchesRequest(record, { filter: "photoContest" })).toBe(true);
		expect(matchesRequest(record, { filter: "**/buyItems.php" })).toBe(false);
	});

	it("lists no requests at limit 0 and only the newest at limit 1", () => {
		const records = [request("https://h/old"), request("https://h/new")];
		expect(listRequests(records, { limit: 0 })).toEqual([]);
		expect(listRequests(records, { limit: 1 }).map(record => record.url)).toEqual(["https://h/new"]);
	});

	it("redacts credential headers in every request record", () => {
		const record = request("https://h/", {
			requestHeaders: {
				Cookie: "sid=1",
				authorization: "Bearer secret-token",
				"Proxy-Authorization": "Basic cHJveHk=",
				accept: "*/*",
			},
			responseHeaders: { "set-cookie": "sid=2" },
		});
		expect(toPublicRecord(record)).toMatchObject({
			requestHeaders: {
				Cookie: "[redacted]",
				authorization: "[redacted]",
				"Proxy-Authorization": "[redacted]",
				accept: "*/*",
			},
			responseHeaders: { "set-cookie": "[redacted]" },
		});
	});
});
