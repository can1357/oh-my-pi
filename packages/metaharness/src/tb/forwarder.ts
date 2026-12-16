/**
 * Per-run loopback forwarder for providers defined only in the host's
 * `models.yml`. The auth gateway deliberately ignores that file, so such
 * providers are served here instead: a request under `/<provider>/…` goes to
 * the provider's real `baseUrl` with its configured credentials (`headers`,
 * `apiKey`) resolved on the host. Guests get the provider definition with
 * `baseUrl` pointed at the tunnelled forwarder and no credentials.
 */
import * as path from "node:path";
import { resolveConfigHeaders, resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { getAgentDir, isRecord } from "@oh-my-pi/pi-utils";
import type { ForwarderConfig } from "./types";

/** Definition fields that carry credentials or routing the forwarder owns. */
const HOST_ONLY_FIELDS: Record<string, true> = {
	baseUrl: true,
	apiKey: true,
	headers: true,
	authHeader: true,
	auth: true,
	transport: true,
};
/** Request headers never forwarded upstream: hop-by-hop, and anything credential-like from the guest. */
const DROPPED_REQUEST_HEADERS = ["host", "connection", "content-length", "authorization", "x-api-key"];
/** Response headers invalidated by fetch's transparent decompression. */
const DROPPED_RESPONSE_HEADERS = ["content-encoding", "content-length", "transfer-encoding", "connection"];

interface Upstream {
	baseUrl: string;
	headers: Record<string, string> | undefined;
	apiKey: string | undefined;
	/** Header the API key travels in, as omp's provider clients send it. */
	keyHeader: "authorization" | "x-api-key";
}

/** A running forwarder. */
export interface ProviderForwarder {
	config: ForwarderConfig;
	stop(): void;
}

/** Provider ids the auth gateway serves, from its `/v1/models`. */
export async function gatewayProviderIds(gatewayUrl: string, token: string): Promise<Set<string>> {
	const url = new URL("/v1/models", gatewayUrl);
	let response: Response;
	try {
		response = await fetch(url, {
			headers: { authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(10_000),
		});
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Cannot reach the auth gateway at ${url}: ${detail}. Check --gateway-url.`);
	}
	if (!response.ok) throw new Error(`auth gateway ${url} answered HTTP ${response.status}`);
	const body: unknown = await response.json();
	const ids = new Set<string>();
	for (const entry of isRecord(body) && Array.isArray(body.data) ? body.data : []) {
		const id = isRecord(entry) ? entry.id : undefined;
		if (typeof id === "string" && id.includes("/")) ids.add(id.slice(0, id.indexOf("/")));
	}
	return ids;
}

/** Start a forwarder for `providerIds`, each defined in the host `models.yml`. */
export async function startProviderForwarder(providerIds: string[]): Promise<ProviderForwarder> {
	const modelsPath = path.join(getAgentDir(), "models.yml");
	const file = Bun.file(modelsPath);
	const parsed: unknown = (await file.exists()) ? Bun.YAML.parse(await file.text()) : null;
	const defined = isRecord(parsed) && isRecord(parsed.providers) ? parsed.providers : {};
	const upstreams = new Map<string, Upstream>();
	const providers: Record<string, Record<string, unknown>> = {};
	for (const id of providerIds) {
		const definition = defined[id];
		if (!isRecord(definition) || typeof definition.baseUrl !== "string") {
			throw new Error(
				`provider ${id} is neither served by the auth gateway nor defined with a baseUrl in ${modelsPath}`,
			);
		}
		if (definition.auth === "oauth") {
			throw new Error(
				`provider ${id} in ${modelsPath} uses OAuth; only header and apiKey credentials can be forwarded`,
			);
		}
		const models = Array.isArray(definition.models) ? definition.models : [];
		if (models.some(model => isRecord(model) && (model.headers !== undefined || model.baseUrl !== undefined))) {
			throw new Error(
				`provider ${id} in ${modelsPath} sets per-model headers or baseUrl, which cannot be forwarded`,
			);
		}
		upstreams.set(id, {
			baseUrl: definition.baseUrl.replace(/\/+$/, ""),
			headers: isRecord(definition.headers) ? (definition.headers as Record<string, string>) : undefined,
			apiKey: typeof definition.apiKey === "string" ? definition.apiKey : undefined,
			keyHeader:
				String(definition.api ?? "").startsWith("anthropic") && definition.authHeader !== true
					? "x-api-key"
					: "authorization",
		});
		const guestDefinition: Record<string, unknown> = { auth: "none" };
		for (const key in definition) if (!HOST_ONLY_FIELDS[key]) guestDefinition[key] = definition[key];
		providers[id] = guestDefinition;
	}

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		// Streamed completions can idle between tokens for long stretches.
		idleTimeout: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const slash = url.pathname.indexOf("/", 1);
			const id = decodeURIComponent(url.pathname.slice(1, slash === -1 ? undefined : slash));
			const upstream = upstreams.get(id);
			if (!upstream) return new Response(`forwarder: unknown provider ${id}`, { status: 404 });
			const headers = new Headers(request.headers);
			for (const name of DROPPED_REQUEST_HEADERS) headers.delete(name);
			const configured = await resolveConfigHeaders(upstream.headers);
			for (const name in configured) headers.set(name, configured[name]);
			if (upstream.apiKey && !headers.has(upstream.keyHeader)) {
				const key = await resolveConfigValue(upstream.apiKey);
				if (key) headers.set(upstream.keyHeader, upstream.keyHeader === "authorization" ? `Bearer ${key}` : key);
			}
			const response = await fetch(
				`${upstream.baseUrl}${slash === -1 ? "" : url.pathname.slice(slash)}${url.search}`,
				{ method: request.method, headers, body: request.body, redirect: "manual", signal: request.signal },
			);
			const responseHeaders = new Headers(response.headers);
			for (const name of DROPPED_RESPONSE_HEADERS) responseHeaders.delete(name);
			return new Response(response.body, {
				status: response.status,
				statusText: response.statusText,
				headers: responseHeaders,
			});
		},
		error(error) {
			return new Response(`forwarder: ${error.message}`, { status: 502 });
		},
	});
	return {
		config: { url: `http://127.0.0.1:${server.port}`, providers },
		stop: () => server.stop(true),
	};
}
