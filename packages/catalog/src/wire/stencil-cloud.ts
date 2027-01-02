/**
 * Stencil Cloud endpoints. The origin is the `base-url` of `providers/stencil.kdl` (override env
 * `STENCIL_CLOUD_URL`); every `/v1/*` route omp calls — models, inference, usage, search, spotlight,
 * systemone — derives from it, so pointing omp at another deployment is one variable.
 */
import { $env } from "@oh-my-pi/pi-utils";
import { providerBaseUrl, providerBaseUrlEnv } from "../compat/providers";
import rules from "../compat/rules.json";
import type { Api } from "../types";

/** Provider id of Stencil Cloud: the `stencil` auth credential and the omp pass model provider. */
export const STENCIL_PROVIDER = "stencil";

/** Env var overriding the Spotlight ranking endpoint (`POST /v1/spotlight`). */
export const STENCIL_SPOTLIGHT_URL_ENV = "STENCIL_SPOTLIGHT_URL";

/** Models accepted by Cloud's `/v1/spotlight`, default first. Custom endpoints can accept other wire ids. */
export const STENCIL_SPOTLIGHT_MODELS: readonly string[] = rules.behavior.spotlightModels;

/** Env var overriding the web search endpoint (`POST /v1/search`). */
export const STENCIL_SEARCH_URL_ENV = "STENCIL_SEARCH_URL";

/** `url` without trailing slashes or a trailing `/v1`: the deployment origin every route hangs off. */
function toOrigin(url: string): string {
	return url.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** Deployment override shared by discovery and the registry's pre-discovery model rows. */
export function stencilCloudOriginOverride(): string | undefined {
	const envName = providerBaseUrlEnv(STENCIL_PROVIDER);
	const configured = envName && $env[envName]?.trim();
	return configured ? toOrigin(configured) : undefined;
}

/** The Cloud origin: `STENCIL_CLOUD_URL` when set, else the production default. */
export function stencilCloudOrigin(): string {
	return stencilCloudOriginOverride() ?? (providerBaseUrl(STENCIL_PROVIDER) as string);
}

/** Wires whose clients append their route to `/v1`; Messages and System One append it to the deployment root. */
const V1_ROOTED_APIS: Partial<Record<Api, true>> = {
	"openai-responses": true,
	"openai-completions": true,
	"openai-images": true,
	"openai-speech": true,
	"openrouter-video": true,
};

/** The base URL a row on `api` carries for the deployment `baseUrl` names (with or without `/v1`). */
export function stencilModelBaseUrl(api: Api, baseUrl: string): string {
	const origin = toOrigin(baseUrl);
	return V1_ROOTED_APIS[api] ? `${origin}/v1` : origin;
}

/**
 * Origin of a configured Stencil Cloud base URL (a provider override or a row's `baseUrl`, with or
 * without `/v1`); blank or absent resolves through {@link stencilCloudOrigin}.
 */
export function normalizeStencilCloudOrigin(baseUrl?: string): string {
	const trimmed = baseUrl?.trim();
	return trimmed ? toOrigin(trimmed) : stencilCloudOrigin();
}

/**
 * The delta tunnel (`GET /v1/tunnel`) of the deployment a model row's `baseUrl` names, so tunneled
 * turns reach the origin that row's HTTP requests reach; blank resolves through {@link stencilCloudOrigin}.
 */
export function stencilCloudTunnelUrl(baseUrl?: string): string {
	return `${normalizeStencilCloudOrigin(baseUrl)}/v1/tunnel`;
}

/**
 * One Cloud endpoint: the endpoint's own override env (`STENCIL_SPOTLIGHT_URL`, `STENCIL_SEARCH_URL`)
 * when set, else `path` under {@link stencilCloudOrigin}.
 */
export function stencilCloudUrl(path: `/v1/${string}`, overrideEnv?: string): string {
	const override = overrideEnv ? $env[overrideEnv]?.trim() : undefined;
	return override || `${stencilCloudOrigin()}${path}`;
}
