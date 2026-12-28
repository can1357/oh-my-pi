import { describe, expect, it } from "bun:test";
import { isUnsupportedProxyError, unsupportedProxyMessage } from "../../src/utils/fetch-timeout";

describe("unsupported proxy errors", () => {
	it("matches Bun's UnsupportedProxyProtocol rejection and nothing else", () => {
		expect(isUnsupportedProxyError(new Error('UnsupportedProxyProtocol fetching "https://x"'))).toBe(true);
		expect(isUnsupportedProxyError(new Error("ConnectionRefused"))).toBe(false);
		expect(isUnsupportedProxyError("UnsupportedProxyProtocol")).toBe(false);
	});

	it("names only the proxy env var whose scheme Bun's fetch cannot use", () => {
		const message = unsupportedProxyMessage({ HTTPS_PROXY: "socks5h://127.0.0.1:1080", NO_PROXY: "localhost" });
		expect(message).toContain("HTTPS_PROXY=socks5h://127.0.0.1:1080");
		expect(message).toMatch(/http:\/\//);

		const httpOnly = unsupportedProxyMessage({ HTTP_PROXY: "http://127.0.0.1:8080" });
		expect(httpOnly).not.toContain("offending");
		expect(httpOnly).toContain("Only http:// and https:// proxies are supported");
	});
});
