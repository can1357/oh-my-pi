import { $flag } from "@oh-my-pi/pi-utils";
import { createAwsAuthenticatedFetch } from "../providers/aws-fetch";
import { resolveAwsAmbientRegion, resolveAwsRegion } from "../utils/aws-profile";
import { type AwsBedrockProviderOptions, hasAwsCredentialSource, resolveAwsBearerToken } from "./aws";
import type { ProviderTransport } from "./build";

/** AWS's own regional Bedrock Runtime host; its control plane is `bedrock.<region>.amazonaws.com`. */
const AWS_BEDROCK_RUNTIME_HOST = /^bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com$/;

/**
 * Control-plane region for model discovery, chosen like a Converse request's
 * (ambient region, then the `baseUrl` region). Undefined when a configured
 * `baseUrl` is not AWS's regional host (VPC endpoint, FIPS, gateway): its
 * control plane cannot be derived.
 */
function discoveryRegion(baseUrl: string | undefined): string | undefined {
	if (!baseUrl) return resolveAwsRegion();
	const host = URL.parse(baseUrl)?.host;
	const baseUrlRegion = host ? AWS_BEDROCK_RUNTIME_HOST.exec(host)?.[1] : undefined;
	return baseUrlRegion && (resolveAwsAmbientRegion() ?? baseUrlRegion);
}

/** Amazon Bedrock request shaping; auth policy lives in `rules/auth/amazon-bedrock.kdl`. */
export const amazonBedrockTransport: ProviderTransport = {
	mapSimpleOptions: options => {
		const awsOptions = options.providerOptions as AwsBedrockProviderOptions | undefined;
		return {
			region: awsOptions?.region,
			profile: awsOptions?.profile,
			bearerToken: awsOptions?.bearerToken,
		};
	},
	// Lists the region's models on the `bedrock` control plane with the same
	// bearer key or SigV4 credential chain Converse uses. A skip-auth proxy
	// setup has no credentials to list with.
	prepareModelDiscovery: config => {
		const region = $flag("AWS_BEDROCK_SKIP_AUTH") ? undefined : discoveryRegion(config.baseUrl);
		const bearerToken = resolveAwsBearerToken(config.apiKey);
		if (!region || (!bearerToken && !hasAwsCredentialSource())) {
			return { ...config, apiKey: undefined, authenticated: false };
		}
		return {
			authenticated: true,
			baseUrl: `https://bedrock.${encodeURIComponent(region)}.amazonaws.com`,
			fetch: createAwsAuthenticatedFetch({ service: "bedrock", region, bearerToken, fetch: config.fetch }),
		};
	},
};
