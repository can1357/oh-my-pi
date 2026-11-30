import { expect, it } from "bun:test";
import { buildBrowserNavigationHeaders } from "@oh-my-pi/pi-coding-agent/web/search/providers/browser-headers";

it("builds complete navigation profiles; the non-randomized one is a fixed Mac Chrome identity copied per call", () => {
	const stable = buildBrowserNavigationHeaders({ randomized: false });
	for (const headers of [buildBrowserNavigationHeaders(), stable]) {
		expect(headers["User-Agent"]).toMatch(/^Mozilla\/5\.0 /);
		expect(headers.Accept).toContain("text/html");
		expect(headers["Accept-Encoding"]).toContain("gzip");
		expect(headers).toMatchObject({
			"Accept-Language": "en-US,en;q=0.9",
			"Upgrade-Insecure-Requests": "1",
			"Sec-Fetch-Dest": "document",
			"Sec-Fetch-Mode": "navigate",
			"Sec-Fetch-Site": "none",
			"Sec-Fetch-User": "?1",
		});
	}
	expect(stable["User-Agent"]).toMatch(/Macintosh.*Chrome\//);
	expect(stable["Sec-Ch-Ua-Platform"]).toBe('"macOS"');
	const again = buildBrowserNavigationHeaders({ randomized: false });
	expect(again).toEqual(stable);
	expect(again).not.toBe(stable);
});
