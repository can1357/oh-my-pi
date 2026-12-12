/**
 * Bun preload for the Kilo UTS CLI E2E fixture process only. Production code
 * hardcodes `https://uts.kiloapps.io` and `https://ai-gateway.kilo.ai`; this
 * preload (passed with `--preload` to the spawned CLI child) rewrites fetches
 * to those two origins onto the loopback fixture named by
 * `KILO_E2E_FIXTURE_BASE`, and throws on every other non-loopback URL so no
 * unexpected external or broker traffic can ever escape the fixture process.
 * Loopback fetches (the fixture itself and the OAuth callback server) pass
 * through untouched.
 */
const fixtureBase = process.env.KILO_E2E_FIXTURE_BASE?.replace(/\/+$/, "");

if (fixtureBase) {
	const originalFetch = globalThis.fetch;
	const rewrite = (raw: string): string => {
		let url: URL;
		try {
			url = new URL(raw);
		} catch {
			throw new Error(`Kilo E2E preload blocked non-absolute fetch URL: ${raw}`);
		}
		if (
			url.origin === "https://uts.kiloapps.io" ||
			url.origin === "https://ai-gateway.kilo.ai" ||
			url.origin === "https://api.kilo.ai"
		) {
			return `${fixtureBase}${url.pathname}${url.search}`;
		}
		if (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1") {
			return raw;
		}
		throw new Error(
			`Kilo E2E preload blocked fetch to non-loopback host ${url.hostname} (${url.origin}); unexpected external traffic must not escape the fixture process`,
		);
	};
	globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
		if (typeof input === "string") return originalFetch(rewrite(input), init);
		if (input instanceof URL) return originalFetch(rewrite(input.toString()), init);
		if (input instanceof Request) {
			const rewritten = rewrite(input.url);
			if (rewritten === input.url) return originalFetch(input, init);
			return originalFetch(new Request(rewritten, init ?? input), init);
		}
		return originalFetch(input, init);
	}) as typeof fetch;
}
