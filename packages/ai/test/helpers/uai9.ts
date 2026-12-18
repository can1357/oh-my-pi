import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { AuthStorage, SqliteAuthCredentialStore } from "../../src/auth-storage";
import type { OAuthAuthInfo, OAuthController, OAuthPrompt } from "../../src/registry/oauth/types";
import { getProviderDefinition } from "../../src/registry/registry";
import type { AssistantMessageEventStream, Context, FetchImpl, StreamOptions } from "../../src/types";
import { requestBodyText } from "../../src/utils/request-body";

export function modelFixture<TApi extends Api>(
	spec: Pick<ModelSpec<TApi>, "id" | "api" | "provider" | "baseUrl"> & Partial<ModelSpec<TApi>>,
) {
	return buildModel({
		name: spec.id,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
		...spec,
	});
}

type PayloadObserver = Pick<StreamOptions, "signal" | "onPayload">;

export async function inspectPayload<T>(run: (observer: PayloadObserver) => AssistantMessageEventStream) {
	let payload: T | undefined;
	const message = await run({
		signal: AbortSignal.abort(),
		onPayload: body => {
			payload = body as T;
		},
	}).result();
	if (payload === undefined)
		throw new Error(`No request payload captured: ${message.errorMessage ?? message.stopReason}`);
	return { payload, message };
}

export function sseResponse(events: Array<object | string>, headers?: Record<string, string>): Response {
	const responseHeaders = new Headers(headers);
	responseHeaders.set("content-type", "text/event-stream");
	const body = events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { headers: responseHeaders });
}

export function ndjson(...frames: object[]): Response {
	return new Response(frames.map(frame => JSON.stringify(frame)).join("\n") + "\n", {
		headers: { "content-type": "application/x-ndjson" },
	});
}

export async function withAuthStorage(check: (storage: AuthStorage) => Promise<void>): Promise<void> {
	const store = new SqliteAuthCredentialStore(new Database(":memory:"));
	try {
		const storage = new AuthStorage(store);
		await storage.credentials.reload();
		await check(storage);
	} finally {
		store.close();
	}
}

export function userContext(content: string, timestamp = 0): Context {
	return { messages: [{ role: "user", content, timestamp }] };
}

export interface CapturedRequest {
	url: string;
	method: string | undefined;
	headers: Headers;
	body: unknown;
	signal: AbortSignal | null | undefined;
	/** The proxy the request was routed through (Bun's `proxy` fetch option). */
	proxy: unknown;
}

export function captureFetch(respond: (request: CapturedRequest) => Response | Promise<Response>) {
	const requests: CapturedRequest[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const headers = new Headers(init?.headers);
		const json = headers.get("content-type")?.includes("application/json") ? requestBodyText(init) : undefined;
		const request = {
			url: input instanceof Request ? input.url : String(input),
			method: init?.method,
			headers,
			body: json === undefined ? init?.body : (JSON.parse(json) as unknown),
			signal: init?.signal,
			proxy: init && "proxy" in init ? init.proxy : undefined,
		};
		requests.push(request);
		return respond(request);
	};
	return { fetch, requests };
}

export function loginAttempt(provider: string, key: string, respond?: (request: CapturedRequest) => Response) {
	const auth: OAuthAuthInfo[] = [];
	const prompts: OAuthPrompt[] = [];
	const { fetch, requests } = captureFetch(
		respond ??
			(({ url }) => {
				throw new Error(`Unexpected login request to ${url}`);
			}),
	);
	const callbacks: OAuthController = {
		fetch,
		onAuth: info => auth.push(info),
		onPrompt: async prompt => {
			prompts.push(prompt);
			return key;
		},
	};
	return { login: () => loginWith(provider, callbacks), auth, prompts, requests };
}

export function expectBearerProbe(requests: CapturedRequest[], url: string, key: string, method = "GET"): void {
	expect(
		requests.map(request => [request.url, request.method ?? "GET", request.headers.get("authorization")]),
	).toEqual([[url, method, `Bearer ${key}`]]);
}

export function loginWith(provider: string, callbacks: OAuthController) {
	const login = getProviderDefinition(provider)?.login;
	if (!login) throw new Error(`No login registered for ${provider}`);
	return login(callbacks);
}
