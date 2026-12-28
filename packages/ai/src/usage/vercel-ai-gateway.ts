import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import { ProviderHttpError } from "../error";
import type { UsageFetchContext, UsageFetchParams, UsageLimit, UsageProvider, UsageReport } from "../usage";
import { isRecord } from "../utils";
import { buildUsageAmount, HOUR_MS, parseIsoTimestamp, throwOnUsageAuthFailure, usageStatus } from "./shared";

const PROVIDER = "vercel-ai-gateway";
const DEFAULT_BASE_URL = "https://ai-gateway.vercel.sh/v1";
const CREDITS_PATH = "/credits";
const TOKEN_PASS_WINDOW_MS = 5 * HOUR_MS;

/**
 * Vercel's catalog base URL already carries `/v1`, while a bare gateway host
 * still serves the versioned route. Normalize both so a custom base URL keeps
 * the key on its own origin, matching the catalog's discovery behavior.
 */
function creditsUrl(baseUrl: string | undefined): string {
	const trimmed = baseUrl?.trim().replace(/\/+$/, "");
	const base = trimmed ? trimmed : DEFAULT_BASE_URL;
	const versioned = /\/v1$/i.test(base) ? base : `${base}/v1`;
	return `${versioned}${CREDITS_PATH}`;
}

function nonNegative(value: unknown): number | undefined {
	const parsed = toNumber(value);
	return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

/**
 * Token Pass is a team-wide monthly allowance with a fixed 5-hour window on the
 * entry tier. `/v1/credits` reports both in dollars: `token_pass` carries the
 * monthly granted/remaining pair, and `window` (present once a request opens
 * one) carries the cap and spend inside the current 5-hour window.
 * `Token Pass Plus` has no 5-hour window, so only the monthly limit appears.
 */
function buildTokenPassLimits(
	provider: UsageFetchParams["provider"],
	tokenPass: Record<string, unknown>,
): UsageLimit[] {
	const limits: UsageLimit[] = [];

	const rawWindow = isRecord(tokenPass.window) ? tokenPass.window : null;
	if (rawWindow) {
		const limit = nonNegative(rawWindow.limit);
		const used = nonNegative(rawWindow.used);
		if (limit !== undefined && limit > 0 && used !== undefined) {
			const amount = buildUsageAmount({ used, limit, remaining: undefined, unit: "usd" });
			const resetsAt = parseIsoTimestamp(rawWindow.resets_at);
			limits.push({
				id: `${PROVIDER}:token-pass:5h`,
				label: "Token Pass 5 Hour",
				// Multiple API keys on one team share the same Token Pass pool; collapse
				// instead of summing when several credentials are stored.
				scope: { provider, windowId: "5h", shared: true },
				window: {
					id: "5h",
					label: "5 Hour",
					durationMs: TOKEN_PASS_WINDOW_MS,
					...(resetsAt !== undefined ? { resetsAt } : {}),
				},
				amount,
				status: usageStatus(amount.usedFraction),
			});
		}
	}

	const granted = nonNegative(tokenPass.granted);
	const remaining = nonNegative(tokenPass.remaining);
	if (granted !== undefined && granted > 0 && remaining !== undefined) {
		const used = Math.max(granted - remaining, 0);
		const amount = buildUsageAmount({ used, limit: granted, remaining, unit: "usd" });
		const resetsAt = parseIsoTimestamp(tokenPass.resets_at);
		limits.push({
			id: `${PROVIDER}:token-pass:monthly`,
			label: "Token Pass Monthly",
			scope: { provider, windowId: "monthly", shared: true },
			window: {
				id: "monthly",
				label: "Monthly",
				...(resetsAt !== undefined ? { resetsAt } : {}),
			},
			amount,
			status: usageStatus(amount.usedFraction),
		});
	}

	return limits;
}

async function fetchVercelAiGatewayUsage(
	params: UsageFetchParams,
	ctx: UsageFetchContext,
): Promise<UsageReport | null> {
	if (params.provider !== PROVIDER) return null;
	const credential = params.credential;
	if (credential.type !== "api_key" || !credential.apiKey) return null;

	const url = creditsUrl(params.baseUrl);
	let payload: unknown;
	try {
		const response = await ctx.fetch(url, {
			headers: {
				Authorization: `Bearer ${credential.apiKey}`,
				Accept: "application/json",
			},
			signal: params.signal,
		});
		if (!response.ok) {
			// A revoked key must purge the cached report instead of serving last-good.
			throwOnUsageAuthFailure(response, "Vercel AI Gateway");
			ctx.logger?.warn("Vercel AI Gateway usage fetch failed", {
				status: response.status,
				statusText: response.statusText,
			});
			return null;
		}
		payload = await response.json();
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("Vercel AI Gateway usage fetch error", { error: String(error) });
		return null;
	}

	if (!isRecord(payload) || !isRecord(payload.token_pass)) return null;
	const limits = buildTokenPassLimits(params.provider, payload.token_pass);
	if (limits.length === 0) return null;

	return {
		provider: params.provider,
		fetchedAt: Date.now(),
		limits,
		metadata: { endpoint: url },
		raw: payload,
	};
}

export const vercelAiGatewayUsageProvider: UsageProvider = {
	id: PROVIDER,
	fetchUsage: fetchVercelAiGatewayUsage,
	supports: params => params.provider === PROVIDER && params.credential.type === "api_key",
	validatesCredentials: true,
};
