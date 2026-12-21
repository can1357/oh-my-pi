export const PRIME_INFERENCE_API_BASE_URL = "https://api.pinference.ai/api/v1" as const;
export const PRIME_TEAM_ID_HEADER = "X-Prime-Team-ID" as const;

export interface PrimeInferenceTeamEnv {
	[key: string]: string | undefined;
	PRIME_TEAM_ID?: string;
}

export function resolvePrimeTeamId(env: PrimeInferenceTeamEnv): string | undefined {
	const trimmed = env.PRIME_TEAM_ID?.trim();
	return trimmed ? trimmed : undefined;
}

export function primeInferenceTeamHeaders(env: PrimeInferenceTeamEnv): Record<string, string> | undefined {
	const teamId = resolvePrimeTeamId(env);
	return teamId ? { [PRIME_TEAM_ID_HEADER]: teamId } : undefined;
}
