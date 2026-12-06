import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { ProviderHttpError } from "../error";
import type {
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageUnit,
	UsageWindow,
} from "../usage";
import { buildUsageAmount, parseIsoTimestamp, percentUsageAmount, usageStatus } from "./shared";

const DEFAULT_BASE_URL = "https://api.mistral.ai/v1";

/**
 * Mistral plan + monthly-allowance usage, mirroring the Vibe CLI's billing reads
 * (`mistral-vibe/vibe/app_server/_billing.py`):
 *
 *   GET {base}/billing/subscription → { plan_name, vibe_payg_enabled }
 *   GET {base}/billing/budget       → { vibe_budget?, api_budget?: { usage_percentage, initial_budget, reset_at } }
 *
 * 401 throws so credential checks flag the key; 403 (member without the
 * `see_org_inference_usage` permission) and 404 (self-hosted platforms without
 * billing) read as "unknown", exactly like upstream treats them.
 */
async function fetchMistralJson(
	ctx: UsageFetchContext,
	params: UsageFetchParams,
	url: string,
): Promise<{ status: number; payload: unknown } | null> {
	try {
		const response = await ctx.fetch(url, {
			headers: { Authorization: `Bearer ${params.credential.apiKey ?? ""}`, Accept: "application/json" },
			signal: params.signal,
		});
		if (response.status === 401) {
			throw new ProviderHttpError(`Mistral billing endpoint returned 401 ${response.statusText}`.trim(), 401);
		}
		if (!response.ok) return null;
		return { status: response.status, payload: await response.json() };
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("Mistral usage fetch error", { url, error: String(error) });
		return null;
	}
}

/** Maps one allowance bucket to a limit; empty or shapeless records read as absent. */
function budgetLimit(args: { id: string; label: string; detail: unknown; unit: UsageUnit }): UsageLimit | null {
	if (!isRecord(args.detail) || !Object.keys(args.detail).length) return null;
	const pctRaw = toNumber(args.detail.usage_percentage);
	if (pctRaw === undefined) return null;
	const pct = Math.min(Math.max(pctRaw, 0), 100);
	const total = toNumber(args.detail.initial_budget);
	if (args.unit === "usd" && total === undefined) return null;
	const limit = Math.max(total ?? 0, 0);
	const used = Math.round(limit * pct) / 100;
	const resetsAt = parseIsoTimestamp(args.detail.reset_at);
	const window: UsageWindow | undefined = resetsAt ? { id: "monthly", label: "Monthly", resetsAt } : undefined;
	return {
		id: args.id,
		label: args.label,
		scope: { provider: "mistral", ...(window ? { windowId: window.id } : {}) },
		...(window ? { window } : {}),
		amount:
			args.unit === "usd"
				? buildUsageAmount({
						used,
						limit,
						remaining: Math.max(limit - used, 0),
						usedFraction: pct / 100,
						unit: "usd",
					})
				: percentUsageAmount(pct),
		status: usageStatus(pct / 100),
	};
}

async function fetchMistralUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== "mistral") return null;
	const credential = params.credential;
	if (credential.type !== "api_key" || !credential.apiKey) return null;

	const baseUrl = (params.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
	const budgetUrl = `${baseUrl}/billing/budget`;
	const [budget, subscription] = await Promise.all([
		fetchMistralJson(ctx, params, budgetUrl),
		fetchMistralJson(ctx, params, `${baseUrl}/billing/subscription`),
	]);
	if (!budget || !isRecord(budget.payload)) return null;

	const currency =
		[budget.payload.vibe_budget, budget.payload.api_budget]
			.map(detail =>
				isRecord(detail) && typeof detail.currency === "string" && detail.currency ? detail.currency : undefined,
			)
			.find(present => present !== undefined) ?? "USD";
	// Renderers hard-code `$` for `unit: "usd"`; non-USD accounts fall back to percent so the glyph stays honest.
	const unit: UsageUnit = currency.toUpperCase() === "USD" ? "usd" : "percent";
	const limits = [
		budgetLimit({ id: "mistral:vibe-budget", label: "Vibe Budget", detail: budget.payload.vibe_budget, unit }),
		budgetLimit({ id: "mistral:api-budget", label: "API Budget", detail: budget.payload.api_budget, unit }),
	].filter(limit => limit !== null);
	if (limits.length === 0) return null;

	const planName =
		subscription && isRecord(subscription.payload) && typeof subscription.payload.plan_name === "string"
			? subscription.payload.plan_name
			: undefined;
	const paygEnabled =
		subscription && isRecord(subscription.payload) && typeof subscription.payload.vibe_payg_enabled === "boolean"
			? subscription.payload.vibe_payg_enabled
			: undefined;
	const metadata: Record<string, unknown> = { endpoint: budgetUrl, currency };
	if (planName) metadata.subscriptionPlan = planName;
	if (paygEnabled !== undefined) metadata.paygEnabled = paygEnabled;

	return {
		provider: params.provider,
		fetchedAt: Date.now(),
		limits,
		metadata,
		raw: budget.payload,
	};
}

export const mistralUsageProvider: UsageProvider = {
	id: "mistral",
	fetchUsage: fetchMistralUsage,
	supports: params => params.provider === "mistral" && params.credential.type === "api_key",
	validatesCredentials: true,
};
