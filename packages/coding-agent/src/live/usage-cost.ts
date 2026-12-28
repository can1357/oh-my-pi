import { resolveCatalogAxis } from "@oh-my-pi/pi-catalog/compat/resolve";
import { isRecord } from "@oh-my-pi/pi-utils";
import { LIVE_MODEL } from "./protocol";

/** Published Codex budget equivalent, not a charge or an account's actual credit spend. */
export function estimateCodexLiveVoiceCost(
	seconds: number,
): { usdBudgetEquivalent: number; paidCreditsEquivalent: number } | undefined {
	const rates = resolveCatalogAxis(
		{ provider: "openai-codex", api: "openai-codex-responses", id: LIVE_MODEL },
		"voiceDurationRates",
	);
	if (!isRecord(rates)) return undefined;
	const { usdPerMinute, creditsPerMinute } = rates;
	if (typeof usdPerMinute !== "number" || typeof creditsPerMinute !== "number") return undefined;
	const minutes = seconds / 60;
	return { usdBudgetEquivalent: minutes * usdPerMinute, paidCreditsEquivalent: minutes * creditsPerMinute };
}
