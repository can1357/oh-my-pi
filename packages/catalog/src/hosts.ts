/**
 * Known model-endpoint host classification — the single vocabulary for the
 * `provider === id || baseUrl.includes(marker)` idiom that gates wire-level
 * behavior (compat detection, routing, header shaping, watchdog floors).
 *
 * Markers are case-insensitive substrings matched against the base URL, NOT
 * parsed hostnames: proxies regularly embed the upstream host in a path
 * segment, and the historical call sites all used substring semantics.
 * Callers that need strict hostname matching — where a substring false
 * positive is dangerous, e.g. the Anthropic official-endpoint OAuth gate —
 * parse the URL and compare the hostname themselves.
 */

import { $env } from "@oh-my-pi/pi-utils";

interface HostClassSpec {
	/** Provider ids that imply this host class regardless of baseUrl. */
	readonly providers?: readonly string[];
	/** Provider-id prefixes that imply this host class (e.g. `xiaomi-token-plan-`). */
	readonly providerPrefixes?: readonly string[];
	/** Lowercase ASCII substrings matched case-insensitively against the base URL. */
	readonly urlMarkers: readonly string[];
	// Strict hostname matching is intentionally not modeled here: the one
	// auth-sensitive consumer (Anthropic official-endpoint) parses the URL
	// itself; every other call site is benign and uses substring matching.
}

export const KNOWN_HOSTS = {
	openai: { providers: ["openai"], urlMarkers: ["api.openai.com"] },
	/** URL-only: a Codex provider rerouted through a proxy does not imply the subscription backend's capabilities. */
	openaiCodex: { urlMarkers: ["chatgpt.com/backend-api", "chat.openai.com/backend-api"] },
	azureOpenAI: {
		providers: ["azure"],
		urlMarkers: [".openai.azure.com", "azure.com/openai", "models.inference.ai.azure.com"],
	},
	openrouter: { providers: ["openrouter"], urlMarkers: ["openrouter.ai"] },
	vercelAIGateway: { providers: ["vercel-ai-gateway"], urlMarkers: ["ai-gateway.vercel.sh"] },
	githubCopilot: { providers: ["github-copilot"], urlMarkers: ["githubcopilot.com", "copilot-api."] },
	anthropic: { providers: ["anthropic"], urlMarkers: ["api.anthropic.com"] },
	/** DeepSeek's first-party API only — gates direct-API quirks (max_tokens field, thinking extraBody). */
	deepseekDirect: { providers: ["deepseek"], urlMarkers: ["api.deepseek.com"] },
	/** Any DeepSeek-operated host (first-party API, web-chat fronts). Wider than `deepseekDirect` on purpose. */
	deepseekFamily: { providers: ["deepseek"], urlMarkers: ["deepseek.com"] },
	cerebras: { providers: ["cerebras"], urlMarkers: ["cerebras.ai"] },
	zai: { providers: ["zai"], urlMarkers: ["api.z.ai"] },
	zhipu: { providers: ["zhipu-coding-plan"], urlMarkers: ["open.bigmodel.cn"] },
	kilo: { providers: ["kilo"], urlMarkers: ["api.kilo.ai"] },
	alibabaDashscope: {
		providers: ["alibaba-coding-plan", "alibaba-token-plan"],
		urlMarkers: ["dashscope", "token-plan."],
	},
	umans: { providers: ["umans"], urlMarkers: ["api.code.umans.ai"] },
	xiaomi: { providers: ["xiaomi"], providerPrefixes: ["xiaomi-token-plan-"], urlMarkers: ["xiaomimimo.com"] },
	xai: { providers: ["xai", "xai-oauth"], urlMarkers: ["api.x.ai"] },
	mistral: { providers: ["mistral"], urlMarkers: ["mistral.ai", "/publishers/mistralai/"] },
	together: { providers: ["together"], urlMarkers: ["api.together.xyz"] },
	baseten: { providers: ["baseten"], urlMarkers: ["baseten.co"] },
	/** URL-only on purpose: the `fireworks`/`firepass` providers route per-model and not every model is Fireworks-shaped. */
	fireworks: { urlMarkers: ["fireworks.ai"] },
	groq: { providers: ["groq"], urlMarkers: ["api.groq.com"] },
	minimax: {
		providers: ["minimax", "minimax-cn", "minimax-code", "minimax-code-cn"],
		urlMarkers: ["api.minimax.io", "api.minimaxi.com", "api.minimax.cn"],
	},
	qwenPortal: { providers: ["qwen-portal"], urlMarkers: ["portal.qwen.ai"] },
	/** NVIDIA NIM (`integrate.api.nvidia.com`). Qwen NIM endpoints take `chat_template_kwargs.enable_thinking`, never top-level `enable_thinking`. */
	nvidia: { providers: ["nvidia"], urlMarkers: ["integrate.api.nvidia.com"] },
	/** Venice AI (`api.venice.ai`). OpenAI-compatible; drives reasoning via top-level `reasoning_effort` (and `venice_parameters.disable_thinking`), and rejects DashScope's top-level `enable_thinking` with a 400 (`additionalProperties: false` request schema). */
	venice: { providers: ["venice"], urlMarkers: ["api.venice.ai"] },
	moonshotNative: {
		providers: ["moonshot", "kimi-code", "kimi-code-global"],
		urlMarkers: ["api.moonshot.ai", "api.kimi.com", "api.kimi.ai"],
	},
	/** Google AI Studio's OpenAI-compatible shim (`/v1beta/openai`) — a subset of chat-completions; rejects `store` with a 400. Native Gemini uses `google-generative-ai` api instead. */
	googleAistudio: { providers: [], urlMarkers: ["generativelanguage.googleapis.com"] },
	opencode: { providers: ["opencode-go", "opencode-zen"], urlMarkers: ["opencode.ai"] },
	/** ZenMux's Anthropic-compatible proxy (`zenmux.ai/api/anthropic`) forwards to signature-enforcing Anthropic. */
	zenmux: { providers: ["zenmux"], urlMarkers: ["zenmux.ai"] },
	chutes: { urlMarkers: ["chutes.ai"] },
} as const satisfies Record<string, HostClassSpec>;

export type KnownHost = keyof typeof KNOWN_HOSTS;

// Host checks fan out across every compatibility field for a model. Bound the
// cache because custom providers may contribute arbitrary endpoints at runtime.
const MAX_URL_HOST_MATCHES = 512;
const urlHostMatches = new Map<string, Map<KnownHost, boolean>>();

function getUrlHostMatches(baseUrl: string): Map<KnownHost, boolean> {
	let matches = urlHostMatches.get(baseUrl);
	if (matches !== undefined) return matches;
	if (urlHostMatches.size === MAX_URL_HOST_MATCHES) urlHostMatches.clear();
	matches = new Map<KnownHost, boolean>();
	urlHostMatches.set(baseUrl, matches);
	return matches;
}

/** URL-only host check (for call sites that have no provider id, e.g. raw env config). */
export function hostMatchesUrl(baseUrl: string | undefined, host: KnownHost): boolean {
	if (!baseUrl) return false;
	const matches = getUrlHostMatches(baseUrl);
	const cached = matches.get(host);
	if (cached !== undefined) return cached;
	const spec: HostClassSpec = KNOWN_HOSTS[host];
	for (const marker of spec.urlMarkers) {
		if (includesAsciiCaseInsensitive(baseUrl, marker)) {
			matches.set(host, true);
			return true;
		}
	}
	matches.set(host, false);
	return false;
}

function matchesProvider(id: string, spec: HostClassSpec): boolean {
	if (spec.providers) {
		for (const provider of spec.providers) {
			if (id === provider) return true;
		}
	}
	if (spec.providerPrefixes) {
		for (const prefix of spec.providerPrefixes) {
			if (id.startsWith(prefix)) return true;
		}
	}
	return false;
}

/** Provider-or-URL host check — the canonical `provider === id || baseUrl.includes(marker)` idiom. */
export function modelMatchesHost(model: { provider: string; baseUrl: string }, host: KnownHost): boolean {
	return matchesProvider(model.provider, KNOWN_HOSTS[host]) || hostMatchesUrl(model.baseUrl, host);
}

function classifyHostClasses<K extends KnownHost>(
	classes: Record<K, HostClassSpec>,
	provider: string,
	baseUrl: string,
) {
	const url: Record<K, boolean> = Object.create(null);
	const model: Record<K, boolean> = Object.create(null);
	for (const host in classes) {
		url[host] = hostMatchesUrl(baseUrl, host);
		model[host] = url[host] || matchesProvider(provider, classes[host]);
	}
	return { url, model };
}

/** Resolve both forms of host classification together when building a provider's compatibility baseline. */
export function classifyEndpointHosts(provider: string, baseUrl: string) {
	return classifyHostClasses(KNOWN_HOSTS, provider, baseUrl);
}

function includesAsciiCaseInsensitive(value: string, lowerNeedle: string): boolean {
	const needleLength = lowerNeedle.length;
	const end = value.length - needleLength;
	for (let start = 0; start <= end; start++) {
		let offset = 0;
		for (; offset < needleLength; offset++) {
			if ((value.charCodeAt(start + offset) | 0x20) !== lowerNeedle.charCodeAt(offset)) break;
		}
		if (offset === needleLength) return true;
	}
	return false;
}

// --- Endpoint-shape predicates (URL path/verb shapes, not vendor hosts) ---

/**
 * Hostname for a Vertex AI GenerateContent / rawPredict / OpenAI-compat
 * request for the given location.
 *
 * - `global` → global endpoint (`aiplatform.googleapis.com`)
 * - `eu` / `us` multi-regions → REP endpoints (`aiplatform.{eu|us}.rep.googleapis.com`)
 * - every other location → regional (`{location}-aiplatform.googleapis.com`)
 *
 * Multi-region codes do NOT follow the regional `{location}-aiplatform` pattern;
 * interpolating them that way yields hosts like `eu-aiplatform.googleapis.com`
 * that 404.
 */
export function resolveVertexEndpointHost(location: string): string {
	if (location === "global") return "aiplatform.googleapis.com";
	if (location === "eu" || location === "us") return `aiplatform.${location}.rep.googleapis.com`;
	return `${location}-aiplatform.googleapis.com`;
}

/**
 * Whether `baseUrl` still names a Vertex `{project}` or `{location}`, raw or
 * percent-encoded. A catalog row for a partner model on Vertex (Anthropic's
 * Messages route) carries its address as such a template.
 */
export function hasVertexUrlTemplate(baseUrl: string | undefined): boolean {
	if (!baseUrl) return false;
	return (
		baseUrl.includes("{project}") ||
		baseUrl.includes("{location}") ||
		baseUrl.includes("%7Bproject%7D") ||
		baseUrl.includes("%7Blocation%7D")
	);
}

/**
 * The project and location that fill a Vertex URL template, from the only
 * variables that fill it, or `undefined` when either is unset: a template no
 * value fills is sent as it stands, and `{location}-aiplatform.googleapis.com`
 * resolves to no host.
 */
export function vertexUrlTemplateValues(): { project: string; location: string } | undefined {
	const project = $env.GOOGLE_CLOUD_PROJECT || $env.GCP_PROJECT || $env.GCLOUD_PROJECT;
	const location = $env.GOOGLE_VERTEX_LOCATION || $env.GOOGLE_CLOUD_LOCATION || $env.VERTEX_LOCATION;
	return project && location ? { project, location } : undefined;
}

/** Vertex AI express-mode OpenAI-compatible endpoint (`…/endpoints/openapi`). */
export function isVertexExpressOpenAIUrl(baseUrl: string): boolean {
	return baseUrl.includes("/endpoints/openapi");
}

/** Vertex AI partner-model raw-predict endpoints (`:streamRawPredict` / `:rawPredict`), e.g. Anthropic or Mistral. */
export function isVertexRawPredictUrl(baseUrl: string): boolean {
	return baseUrl.includes(":streamRawPredict") || baseUrl.includes(":rawPredict");
}

// Vertex AI partner-publisher Responses base: an HTTPS Vertex AI host (global, EU/US REP, or a
// regional `{location}-aiplatform` host, raw or templated), the `/v1/projects/…/locations/…` path, then
// exactly `/publishers/meta/v1` or `/publishers/openai/v1`. Any other host is not a Vertex destination.
const VERTEX_PUBLISHER_RESPONSES_URL =
	/^https:\/\/(?:(?:[a-z0-9-]+|\{location\}|%7Blocation%7D)-aiplatform\.googleapis\.com|aiplatform(?:\.(?:eu|us)\.rep)?\.googleapis\.com)\/v1\/projects\/[^/?#]+\/locations\/[^/?#]+\/publishers\/(?:meta|openai)\/v1\/?$/;

// URI schemes and DNS hostnames are case-insensitive; the path is not. Lowercase (ASCII) only the
// scheme+host prefix before the strict match above, so `HTTPS://AIPLATFORM.GOOGLEAPIS.COM/…` still
// matches while an uppercase path stays rejected and proxy/userinfo/suffix tricks gain nothing.
const VERTEX_SCHEME_HOST_PREFIX = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i;
const ASCII_UPPERCASE = /[A-Z]/g;

/** Vertex AI partner-publisher Responses endpoints (`/publishers/meta/v1`, `/publishers/openai/v1`) speaking the OpenAI Responses wire. */
export function isVertexPublisherResponsesUrl(baseUrl: string): boolean {
	const prefix = VERTEX_SCHEME_HOST_PREFIX.exec(baseUrl)?.[0];
	if (!prefix) return VERTEX_PUBLISHER_RESPONSES_URL.test(baseUrl);
	// `%7B…%7D` template escapes stay as written: the strict pattern spells them uppercase.
	const loweredHost = prefix
		.replace(ASCII_UPPERCASE, char => char.toLowerCase())
		.replaceAll("%7b", "%7B")
		.replaceAll("%7d", "%7D");
	return loweredHost === prefix
		? VERTEX_PUBLISHER_RESPONSES_URL.test(baseUrl)
		: VERTEX_PUBLISHER_RESPONSES_URL.test(loweredHost + baseUrl.slice(prefix.length));
}

// Google Vertex AI hosts: the global, REP (`eu`/`us`) and regional `{location}-aiplatform` endpoints.
const VERTEX_AI_HOSTNAME = /^(?:[a-z0-9-]+-)?aiplatform(?:\.(?:eu|us)\.rep)?\.googleapis\.com$/;

/**
 * Whether `url` parses as an HTTPS request to a Vertex AI host. Judged on the parsed hostname, so a `#`,
 * `@` or `\` inside an expanded location cannot move the request to another host.
 */
export function isVertexAiDestination(url: string): boolean {
	if (!URL.canParse(url)) return false;
	const { protocol, hostname } = new URL(url);
	return protocol === "https:" && VERTEX_AI_HOSTNAME.test(hostname);
}

/**
 * Vertex AI Anthropic raw-predict endpoints: the only publisher whose body is the
 * Messages shape, carrying `anthropic_version` instead of `model`.
 */
export function isVertexAnthropicRawPredictUrl(baseUrl: string): boolean {
	return baseUrl.includes("/publishers/anthropic/") && isVertexRawPredictUrl(baseUrl);
}

// Bedrock inference endpoints, per AWS's endpoint and PrivateLink docs:
// - bedrock-runtime: `bedrock-runtime.<region>.amazonaws.com`, FIPS `bedrock-runtime-fips.<region>.amazonaws.com`
// - bedrock-mantle: `bedrock-mantle.<region>.api.aws`; the bundled provider keeps a `{region}`
//   template until request preparation fills it in
// - PrivateLink endpoint-specific names for either service, Regional or zonal:
//   `<vpce-id>[-<az>].<service>.<region>.vpce.amazonaws.com`
// With private DNS enabled, a VPC endpoint answers on the public names above.
const BEDROCK_PUBLIC_HOST =
	/^(?:(?<runtime>bedrock-runtime(?:-fips)?)\.[a-z0-9-]+\.amazonaws\.com|bedrock-mantle\.(?:[a-z0-9-]+|\{region\})\.api\.aws)$/;
const BEDROCK_PRIVATELINK_HOST =
	/^vpce-[a-z0-9-]+\.(?:(?<runtime>bedrock-runtime(?:-fips)?)|bedrock-mantle)\.[a-z0-9-]+\.vpce\.amazonaws\.com$/;

function hasPathPrefix(pathname: string, prefix: string): boolean {
	return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * Amazon Bedrock API route on a bedrock-runtime or bedrock-mantle endpoint
 * (public, FIPS, or PrivateLink hostname):
 * - `anthropic`: the Anthropic Messages API under `/anthropic`.
 * - `openai`: the OpenAI-compatible APIs under `/openai`, plus Mantle's
 *   documented `/v1` base (`https://bedrock-mantle.<region>.api.aws/v1`).
 * - `runtime`: the bedrock-runtime origin itself, where Converse and
 *   InvokeModel live under `/model/<id>/…`.
 *
 * Hostnames are parsed strictly so proxies that embed these hosts in a path
 * do not match.
 */
export function isBedrockRouteUrl(baseUrl: string | undefined, route: "openai" | "anthropic" | "runtime"): boolean {
	if (!baseUrl) return false;
	let url: URL;
	try {
		url = new URL(baseUrl);
	} catch {
		return false;
	}
	if (url.protocol !== "https:") return false;
	const host = BEDROCK_PUBLIC_HOST.exec(url.hostname) ?? BEDROCK_PRIVATELINK_HOST.exec(url.hostname);
	if (!host) return false;
	const isMantle = host.groups?.runtime === undefined;
	if (route === "runtime") return !isMantle && url.pathname === "/";
	if (route === "anthropic") return hasPathPrefix(url.pathname, "/anthropic");
	return hasPathPrefix(url.pathname, "/openai") || (isMantle && hasPathPrefix(url.pathname, "/v1"));
}

/** Amazon Bedrock's OpenAI-compatible routes; see {@link isBedrockRouteUrl}. */
export function isBedrockOpenAIUrl(baseUrl: string | undefined): boolean {
	return isBedrockRouteUrl(baseUrl, "openai");
}

/**
 * True when `baseUrl` resolves to a loopback, RFC1918 or `.local` host — local/LAN servers
 * (llama.cpp, vLLM, sglang) registered under any provider id. Hostname only; ports, paths and
 * unparseable URLs do not count.
 */
export function hasLocalLoopbackBaseUrl(
	baseUrl: string | undefined,
	options?: { stripTrailingDot?: boolean },
): boolean {
	if (!baseUrl) return false;
	let hostname: string;
	try {
		hostname = new URL(baseUrl).hostname.toLowerCase();
		if (options?.stripTrailingDot !== false && hostname.endsWith(".")) hostname = hostname.slice(0, -1);
	} catch {
		return false;
	}
	if (
		hostname === "localhost" ||
		hostname === "127.0.0.1" ||
		hostname === "0.0.0.0" ||
		hostname === "::1" ||
		hostname === "[::1]"
	) {
		return true;
	}
	// RFC1918 private IPv4 ranges.
	if (hostname.startsWith("10.")) return true;
	if (hostname.startsWith("192.168.")) return true;
	if (/^172\.(1[6-9]|2[0-9]|3[01])\./.test(hostname)) return true;
	// Common ".local" mDNS hostnames used for home-LAN boxes.
	if (hostname.endsWith(".local")) return true;
	return false;
}
