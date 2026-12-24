import type { UsageReport } from "@oh-my-pi/pi-ai";
import { fetchAuthGatewayUsage } from "@oh-my-pi/pi-ai/auth-gateway/usage-client";
import { AuthGatewayError } from "@oh-my-pi/pi-ai/error";
import { errorMessage, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AuthGatewayEndpoint, ModelRegistry } from "../config/model-registry";

/**
 * Reports from every auth gateway this install's pi-native providers ride, for
 * the providers routed through it only. Saved resets are dropped: they can only
 * be spent on the gateway host. A gateway that fails is passed to `onError` and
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
				const { reports } = await fetchAuthGatewayUsage({
					baseUrl: endpoint.baseUrl,
					token: endpoint.token,
					signal,
				});
				return reports
					.filter(report => endpoint.providers.includes(report.provider))
					.map(report => ({ ...report, resetCredits: undefined }));
			} catch (error) {
				onError(endpoint, error);
				return [];
			}
		}),
	);
	return results.flat();
}

/** One terminal-safe line saying why a gateway's usage is missing. The error text may echo the remote response. */
export function formatGatewayUsageFailure(endpoint: AuthGatewayEndpoint, error: unknown): string {
	const hint =
		error instanceof AuthGatewayError && error.status === 403
			? ' Give this client "usage": true in the gateway\'s clients file.'
			: "";
	const reason = sanitizeText(errorMessage(error).replace(/[\r\n\t]+/g, " "));
	return `Auth gateway ${endpoint.baseUrl} (${endpoint.providers.join(", ")}): usage unavailable: ${reason}.${hint}`;
}
