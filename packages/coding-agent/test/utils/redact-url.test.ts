import { describe, expect, it } from "bun:test";
import { redactUrlForLog } from "@oh-my-pi/pi-coding-agent/utils/redact-url";

describe("redactUrlForLog", () => {
	it("redacts credential-bearing query params and userinfo but keeps the rest", () => {
		const query = redactUrlForLog("https://mcp.exa.ai/mcp?exaApiKey=sk-secret-123&foo=bar");
		expect(query).not.toContain("sk-secret-123");
		expect(query).toContain("https://mcp.exa.ai/mcp");
		expect(query).toContain("foo=bar");

		const userinfo = redactUrlForLog("http://reviewer:topsecret@127.0.0.1:11434/v1");
		expect(userinfo).not.toContain("topsecret");
		expect(userinfo).not.toContain("reviewer");
		expect(userinfo).toContain("127.0.0.1:11434/v1");
	});

	it.each([
		["not a url?apiKey=zzz", "not a url"],
		["not a url#t=zzz", "not a url"],
		["http://user:pw@exa mple?x=1", "http://exa mple"],
		["http://user:p/w@exa mple/a", "http://exa mple/a"],
		["http://user:p@w@exa mple/a", "http://exa mple/a"],
	])("drops query, fragment and userinfo of unparseable URL %p", (url, redacted) => {
		expect(redactUrlForLog(url)).toBe(redacted);
	});
});
