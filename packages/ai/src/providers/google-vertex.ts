import { resolveVertexEndpointHost } from "@oh-my-pi/pi-catalog/hosts";
import { $env } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import type { Context, Model, StreamFunction } from "../types";
import type { AssistantMessageEventStream } from "../utils/event-stream";
import { getVertexAccessToken } from "./google-auth";
import {
	buildGoogleGenerateContentParams,
	type GoogleGenAIRequestPlan,
	type GoogleSharedStreamOptions,
	streamGoogleGenAI,
} from "./google-shared";

export interface GoogleVertexOptions extends GoogleSharedStreamOptions {
	project?: string;
	location?: string;
}

// `v1beta1`, the Google Gen AI SDK's default: Agent Platform serves long decodes
// (`continuationToken`, Gemini 4 Hydrogen past 65,536 output tokens) only there.
// https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-hydrogen#known-issues
const API_VERSION = "v1beta1";

export const streamGoogleVertex: StreamFunction<"google-vertex"> = (
	model: Model<"google-vertex">,
	context: Context,
	options?: GoogleVertexOptions,
): AssistantMessageEventStream => {
	return streamGoogleGenAI({
		model,
		context,
		options,
		api: "google-vertex",
		prepare: async (): Promise<GoogleGenAIRequestPlan> => {
			const apiKey = resolveApiKey(options);
			const params = buildGoogleGenerateContentParams(model, context, options ?? {});
			params.config ||= {};
			if (!params.config.safetySettings) {
				params.config.safetySettings = [
					{
						category: "HARM_CATEGORY_HATE_SPEECH",
						threshold: "OFF",
					},
					{
						category: "HARM_CATEGORY_DANGEROUS_CONTENT",
						threshold: "OFF",
					},
					{
						category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
						threshold: "OFF",
					},
					{
						category: "HARM_CATEGORY_HARASSMENT",
						threshold: "OFF",
					},
				];
			}
			const baseHeaders: Record<string, string> = {
				...model.headers,
				...options?.headers,
			};
			// Vertex AI ignores a `serviceTier` request-body field (unlike the direct
			// Gemini API); priority must travel as a request header. Only `priority`
			// has a documented Vertex request control — `flex` has none, so it's a no-op.
			if (options?.serviceTier === "priority") {
				baseHeaders["X-Vertex-AI-LLM-Shared-Request-Type"] = "priority";
			}

			if (apiKey) {
				const { url, fallbackUrl } = resolveVertexApiKeyEndpoint(model.id, options);
				return {
					params,
					url,
					fallbackUrl,
					headers: {
						...baseHeaders,
						"x-goog-api-key": apiKey,
					},
					fetch: options?.fetch,
				};
			}

			const project = resolveProject(options);
			const location = resolveLocation(options);
			const accessToken = await getVertexAccessToken({ signal: options?.signal, fetch: options?.fetch });
			const host = resolveVertexEndpointHost(location);
			const url = `https://${host}/${API_VERSION}/projects/${project}/locations/${location}/publishers/google/models/${model.id}:streamGenerateContent?alt=sse`;
			return {
				params,
				url,
				headers: { ...baseHeaders, Authorization: `Bearer ${accessToken}` },
				fetch: options?.fetch,
			};
		},
	});
};

/** Request URLs for API-key auth. `fallbackUrl` is the URL to retry once when `url` returns 404. */
export function resolveVertexApiKeyEndpoint(
	modelId: string,
	options?: Pick<GoogleVertexOptions, "project" | "location">,
): { url: string; fallbackUrl: string | undefined } {
	// With a known project, use the explicit project/location path: the
	// project-less express URL resolves to the key's default region, which
	// 404s for models published only on `locations/global`.
	const project = resolveOptionalProject(options);
	// Explicit `location` is a deliberate residency choice: honor it and let
	// a 404 surface. An ambient env-derived region falls back to the global
	// endpoint so a stray GOOGLE_*_LOCATION never breaks a previously-working
	// global-only request.
	const explicitLocation = options?.location;
	const location = explicitLocation ?? resolveAmbientLocation() ?? "global";
	const host = resolveVertexEndpointHost(location);
	const modelPath = `publishers/google/models/${modelId}:streamGenerateContent?alt=sse`;
	const pathFor = (loc: string) =>
		project ? `${API_VERSION}/projects/${project}/locations/${loc}/${modelPath}` : `${API_VERSION}/${modelPath}`;
	const useGlobalFallback = !explicitLocation && host !== "aiplatform.googleapis.com";
	return {
		url: `https://${host}/${pathFor(location)}`,
		fallbackUrl: useGlobalFallback ? `https://aiplatform.googleapis.com/${pathFor("global")}` : undefined,
	};
}

function resolveApiKey(options?: GoogleVertexOptions): string | undefined {
	// options.apiKey may contain sentinel values like "<authenticated>" or "N/A"
	// leaked from the agent loop — only use it if it looks like a real API key.
	const optKey = options?.apiKey;
	const realKey = optKey && !optKey.startsWith("<") && optKey !== "N/A" ? optKey : undefined;
	return realKey || $env.GOOGLE_CLOUD_API_KEY;
}

function resolveOptionalProject(options?: GoogleVertexOptions): string | undefined {
	return options?.project || $env.GOOGLE_CLOUD_PROJECT || $env.GCP_PROJECT || $env.GCLOUD_PROJECT || undefined;
}

function resolveProject(options?: GoogleVertexOptions): string {
	const project = resolveOptionalProject(options);
	if (!project) {
		throw new AIError.ConfigurationError(
			"Vertex AI requires a project ID. Set GOOGLE_CLOUD_PROJECT/GCP_PROJECT/GCLOUD_PROJECT or pass project in options.",
		);
	}
	return project;
}

function resolveAmbientLocation(): string | undefined {
	return $env.GOOGLE_VERTEX_LOCATION || $env.GOOGLE_CLOUD_LOCATION || $env.VERTEX_LOCATION || undefined;
}
function resolveOptionalLocation(options?: GoogleVertexOptions): string | undefined {
	return options?.location || resolveAmbientLocation();
}
function resolveLocation(options?: GoogleVertexOptions): string {
	const location = resolveOptionalLocation(options);
	if (!location) {
		throw new AIError.ConfigurationError(
			"Vertex AI requires a location. Set GOOGLE_VERTEX_LOCATION/GOOGLE_CLOUD_LOCATION/VERTEX_LOCATION or pass location in options.",
		);
	}
	return location;
}
