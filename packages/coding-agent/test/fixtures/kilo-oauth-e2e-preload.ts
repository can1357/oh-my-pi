/**
 * Bun preload for the Kilo UTS CLI E2E fixture process only. Production code
 * hardcodes `https://uts.kiloapps.io` and `https://ai-gateway.kilo.ai`; this
 * preload (passed with `--preload` to the spawned CLI child) rewrites fetches
 * to those two origins onto the loopback fixture named by
 * `KILO_E2E_FIXTURE_BASE`. Every other URL passes through untouched.
 */
const fixtureBase = process.env.KILO_E2E_FIXTURE_BASE?.replace(/\/+$/, "");

if (fixtureBase) {
	const originalFetch = globalThis.fetch;
	const rewrite = (raw: string): string => {
		try {
			const url = new URL(raw);
			if (url.origin === "https://uts.kiloapps.io" || url.origin === "https://ai-gateway.kilo.ai") {
				return `${fixtureBase}${url.pathname}${url.search}`;
			}
		} catch {
			// Not an absolute URL: leave it for the real fetch to resolve.
		}
		return raw;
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
