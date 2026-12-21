import { $env } from "@oh-my-pi/pi-utils";
import { PRIME_TEAM_ID_HEADER, primeInferenceTeamHeaders } from "@oh-my-pi/pi-catalog/wire/prime-inference";
import type { ProviderTransport } from "./build";

const TEAM_HEADER_LOWER = PRIME_TEAM_ID_HEADER.toLowerCase();

function hasExplicitTeamHeader(headers: Record<string, string> | undefined): boolean {
	if (!headers) return false;
	return Object.keys(headers).some(key => key.toLowerCase() === TEAM_HEADER_LOWER);
}

/** Attaches optional `X-Prime-Team-ID` from `PRIME_TEAM_ID` unless the request or model already sets one. */
export const primeInferenceTransport: ProviderTransport = {
	prepareRequest: (model, options) => {
		const teamHeaders = primeInferenceTeamHeaders($env);
		if (!teamHeaders) return { model, options };
		if (hasExplicitTeamHeader(options.headers) || hasExplicitTeamHeader(model.headers)) {
			return { model, options };
		}
		return {
			model,
			options: {
				...options,
				headers: { ...teamHeaders, ...options.headers },
			},
		};
	},
};
