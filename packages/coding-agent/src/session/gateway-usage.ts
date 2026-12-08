import type { UsageReport } from "@oh-my-pi/pi-ai";
import { fetchAuthGatewayUsage } from "@oh-my-pi/pi-ai/auth-gateway/usage-client";
import type { AuthGatewayEndpoint, ModelRegistry } from "../config/model-registry";

/**
 * Reports from every auth gateway this install's pi-native providers ride, as
 * if their accounts were local. A gateway that fails is passed to `onError` and
 * contributes nothing; it never fails the read.
 */
export async function fetchGatewayUsageReports(
	modelRegistry: Pick<ModelRegistry, "getAuthGatewayEndpoints">,
	onError: (endpoint: AuthGatewayEndpoint, error: unknown) => void,
	signal?: AbortSignal,
): Promise<UsageReport[]> {
	const endpoints = await modelRegistry.getAuthGatewayEndpoints();
	const results = await Promise.all(
		endpoints.map(async endpoint => {
			try {
				return (await fetchAuthGatewayUsage({ baseUrl: endpoint.baseUrl, token: endpoint.token, signal })).reports;
			} catch (error) {
				onError(endpoint, error);
				return [];
			}
		}),
	);
	return results.flat();
}
