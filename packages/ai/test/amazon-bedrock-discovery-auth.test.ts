import { expect, test } from "bun:test";
import { clearAwsCredentialCache } from "@oh-my-pi/pi-ai/providers/aws-credentials";
import {
	AUTHENTICATED_SENTINEL,
	getProviderDefinition,
	type ProviderModelDiscoveryConfig,
} from "@oh-my-pi/pi-ai/registry";
import { withEnv } from "./helpers";
import { type CapturedRequest, captureRequests } from "./helpers/uai7";

const cleanAwsEnv = {
	AWS_ACCESS_KEY_ID: undefined,
	AWS_SECRET_ACCESS_KEY: undefined,
	AWS_SESSION_TOKEN: undefined,
	AWS_BEARER_TOKEN_BEDROCK: undefined,
	AWS_BEDROCK_SKIP_AUTH: undefined,
	AWS_PROFILE: undefined,
	AWS_REGION: undefined,
	AWS_DEFAULT_REGION: undefined,
	AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
	AWS_ROLE_ARN: undefined,
	AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
	AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
	AWS_EC2_METADATA_SERVICE_ENDPOINT: undefined,
	AWS_EC2_METADATA_DISABLED: "true",
	AWS_SHARED_CREDENTIALS_FILE: "/missing/aws-credentials",
	AWS_CONFIG_FILE: "/missing/aws-config",
};
const sigV4 = { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "example-secret" };

/** Prepare Bedrock discovery under `env` and send one listing through the prepared fetch. */
async function prepare(
	env: Record<string, string | undefined>,
	baseUrl?: string,
): Promise<{ config?: ProviderModelDiscoveryConfig; request?: CapturedRequest }> {
	const { fetch, requests } = captureRequests(() => Response.json({ modelSummaries: [] }));
	let config: ProviderModelDiscoveryConfig | undefined;
	await withEnv({ ...cleanAwsEnv, ...env }, async () => {
		clearAwsCredentialCache();
		try {
			// Credential-chain auth reaches discovery as the registry's marker, never a real key.
			config = getProviderDefinition("amazon-bedrock")?.prepareModelDiscovery?.({
				apiKey: AUTHENTICATED_SENTINEL,
				baseUrl,
				fetch,
			});
			if (config?.authenticated) await config.fetch?.(`${config.baseUrl}/foundation-models?byOutputModality=TEXT`);
		} finally {
			clearAwsCredentialCache();
		}
	});
	return { config, request: requests[0] };
}

test("SigV4-signs control-plane listings in the ambient region without unsent headers", async () => {
	const { config, request } = await prepare(
		{ ...sigV4, AWS_REGION: "eu-west-2" },
		"https://bedrock-runtime.us-east-1.amazonaws.com",
	);
	expect(config?.baseUrl).toBe("https://bedrock.eu-west-2.amazonaws.com");
	const authorization = request?.headers.get("authorization") ?? "";
	expect(authorization).toContain("/eu-west-2/bedrock/aws4_request");
	// A body-less GET sends no content-type, so the signature must not cover one.
	expect(authorization).toContain("SignedHeaders=host;x-amz-content-sha256;x-amz-date,");
	expect(request?.headers.get("content-type")).toBeNull();
});

test("falls back to the configured runtime host's region", async () => {
	const { config } = await prepare(sigV4, "https://bedrock-runtime.ap-southeast-2.amazonaws.com");
	expect(config?.baseUrl).toBe("https://bedrock.ap-southeast-2.amazonaws.com");
});

test("sends a Bedrock API key as a bearer token", async () => {
	const { request } = await prepare({ AWS_BEARER_TOKEN_BEDROCK: "test-token" });
	expect(request?.url).toBe("https://bedrock.us-east-1.amazonaws.com/foundation-models?byOutputModality=TEXT");
	expect(request?.headers.get("authorization")).toBe("Bearer test-token");
});

test.each([
	["no AWS credentials", {}, undefined],
	["a gateway baseUrl", sigV4, "https://gateway.example.com/bedrock"],
	["the skip-auth proxy flag", { ...sigV4, AWS_BEDROCK_SKIP_AUTH: "1" }, undefined],
] as const)("skips discovery with %s", async (_name, env, baseUrl) => {
	const { config, request } = await prepare(env, baseUrl);
	expect(config?.authenticated).toBe(false);
	expect(request).toBeUndefined();
});
