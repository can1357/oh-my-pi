import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";

export interface RecordedRequest {
	url: URL;
	init?: RequestInit;
	headers: Headers;
	/** The JSON-parsed request body, or undefined without one. */
	body: unknown;
}

/**
 * A fetch that records every request and answers with `respond`'s result: a `Response` as is, anything else as a
 * 200 JSON body.
 */
export function recordingFetch(respond: (url: URL, init?: RequestInit) => unknown = () => ({})) {
	const requests: RecordedRequest[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input.toString());
		requests.push({
			url,
			init,
			headers: new Headers(init?.headers),
			body: init?.body ? JSON.parse(String(init.body)) : undefined,
		});
		const answer = respond(url, init);
		return answer instanceof Response
			? answer
			: new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } });
	};
	return { fetch, requests };
}

/** Search params for a bundled `web/<provider>` model resolved through `authStorage`. */
export function webSearchParams(provider: string, authStorage: AuthStorage, query: string, sessionId: string) {
	const modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
	const model = modelRegistry.find("web", provider);
	if (!model) throw new Error(`Expected bundled web/${provider} model`);
	return { query, authStorage, model, modelRegistry, systemPrompt: `${provider} test prompt`, sessionId } as const;
}

/** Run `run` with the given env vars set (undefined deletes), restoring the previous values afterwards. */
export async function withEnv<T>(vars: Record<string, string | undefined>, run: () => T | Promise<T>): Promise<T> {
	const saved = Object.keys(vars).map(key => [key, process.env[key]] as const);
	for (const key in vars) {
		const value = vars[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await run();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}
