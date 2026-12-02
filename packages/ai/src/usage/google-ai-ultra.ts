import { quotaTierFor, quotaTierLabels } from "@oh-my-pi/pi-catalog/compat/behavior";
import type { CredentialRankingContext, CredentialRankingStrategy } from "../usage";
import { DAY_MS } from "./shared";

const PROVIDER = "google-ai-ultra";
const UNKNOWN_POOL = "pool:unknown";

function poolScope(context: CredentialRankingContext | undefined): string {
	const pool = context?.modelId ? quotaTierFor(PROVIDER, context.modelId) : undefined;
	return pool ? `pool:${pool}` : UNKNOWN_POOL;
}

/**
 * Google AI plan quotas are independent daily pools per model family, and the
 * plan exposes no usage endpoint. A daily-cap 429 therefore blocks only the
 * capped family's pool on that account, so the other Gemini models stay
 * selectable until the reset.
 */
export const googleAiUltraRankingStrategy: CredentialRankingStrategy = {
	findWindowLimits() {
		return {};
	},
	blockScope: poolScope,
	blockScopes(context) {
		if (context) return [poolScope(context)];
		return [...quotaTierLabels(PROVIDER).map(pool => `pool:${pool}`), UNKNOWN_POOL];
	},
	windowDefaults: { primaryMs: DAY_MS, secondaryMs: DAY_MS },
};
