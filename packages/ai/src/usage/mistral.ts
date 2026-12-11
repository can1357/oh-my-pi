import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { ProviderHttpError } from "../error";
import type {
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageWindow,
} from "../usage";
import { buildUsageAmount, DAY_MS, parseIsoTimestamp, percentUsageAmount, usageStatus } from "./shared";

const DEFAULT_BASE_URL = "https://api.mistral.ai/v1";
const DEFAULT_CONSOLE_ORIGIN = "https://console.mistral.ai";
const MONTHLY_WINDOW = { id: "monthly", label: "Monthly", durationMs: 30 * DAY_MS } as const;

/** Display titles for `plan_name`, as the Vibe CLI shows them. */
const PLAN_TITLES: Record<string, string> = {
	FREE: "Free",
	INDIVIDUAL: "Pro",
	EDU: "Student",
	TEAM: "Team",
};

/** Strips control characters and caps length: the value reaches terminal output verbatim. */
function sanitizeCode(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = value
		.replace(/[^\x20-\x7E]/g, "")
		.trim()
		.slice(0, 24);
	return cleaned || undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

function planTitle(subscription: unknown): string | undefined {
	if (!isRecord(subscription)) return undefined;
	if (subscription.enterprise === true) return "Enterprise";
	const name = sanitizeCode(subscription.plan_name);
	return name ? (PLAN_TITLES[name.toUpperCase()] ?? name) : undefined;
}

/**
 * One budget from `/billing/budget`. The spec's examples carry string-typed
 * amounts, so `toNumber` accepts both shapes. A nonpositive `initial_budget`
 * is no allowance at all (Vibe omits it), and a missing or non-numeric
 * `usage_percentage` is unknown, not empty.
 */
function budgetLimit(args: {
	id: string;
	label: string;
	detail: unknown;
	payg: boolean | undefined;
	provider: UsageFetchParams["provider"];
}): UsageLimit | null {
	if (!isRecord(args.detail) || !Object.keys(args.detail).length) return null;
	const pctRaw = toNumber(args.detail.usage_percentage);
	if (pctRaw === undefined) return null;
	// Preserve overage: a $150 budget at 105% is $157.50 used, and renderers
	// clamp progress bars themselves.
	const pct = Math.max(pctRaw, 0);
	const usedFraction = pct / 100;
	const budget = toNumber(args.detail.initial_budget);
	if (budget === undefined || budget <= 0) return null;
	const currency = sanitizeCode(args.detail.currency);
	const used = Math.round(budget * pct) / 100;
	const resetsAt = parseIsoTimestamp(args.detail.reset_at);
	const window: UsageWindow = { ...MONTHLY_WINDOW, ...(resetsAt !== undefined ? { resetsAt } : {}) };
	const notes: string[] = [];
	// Renderers hard-code `$` for `unit: "usd"`: only a bucket that explicitly
	// reports USD gets absolute amounts, every other currency stays percent.
	if (currency !== "USD") notes.push(`${budget} ${currency ?? "unknown currency"} monthly budget`);
	if (args.payg === true) notes.push("pay-as-you-go past the allowance");
	return {
		id: args.id,
		label: args.label,
		scope: { provider: args.provider, windowId: window.id, shared: true },
		window,
		amount:
			currency === "USD"
				? buildUsageAmount({
						used,
						limit: budget,
						remaining: Math.max(budget - used, 0),
						usedFraction,
						unit: "usd",
					})
				: percentUsageAmount(Math.min(pct, 100)),
		// With pay-as-you-go, usage past 100% bills instead of stopping. An
		// unknown PAYG state past the allowance is reported as unknown, never
		// as a hard cap the account may not have.
		status:
			usedFraction >= 1
				? args.payg === true
					? "warning"
					: args.payg === false
						? "exhausted"
						: "unknown"
				: usageStatus(usedFraction),
		...(notes.length > 0 ? { notes } : {}),
	};
}

/**
 * GET one billing route. Only a rejected budget read may fail the whole
 * report (`fatal401`); every other failure — including the auxiliary reads'
 * own 401s — degrades to `undefined` so a successful budget survives.
 */
async function getJson(
	ctx: UsageFetchContext,
	params: UsageFetchParams,
	url: string,
	fatal401: boolean,
): Promise<unknown | undefined> {
	try {
		const response = await ctx.fetch(url, {
			headers: { Accept: "application/json", Authorization: `Bearer ${params.credential.apiKey ?? ""}` },
			signal: params.signal,
		});
		if (response.status === 401 && fatal401) {
			throw new ProviderHttpError(`Mistral billing endpoint returned 401 ${response.statusText}`.trim(), 401);
		}
		if (!response.ok) {
			// 403: a member without the `see_org_inference_usage` permission;
			// 404: a platform without billing. Neither invalidates the key.
			const log = response.status === 403 || response.status === 404 ? ctx.logger?.debug : ctx.logger?.warn;
			log?.call(ctx.logger, "Mistral billing read failed", { url, status: response.status });
			return undefined;
		}
		return await response.json();
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("Mistral billing read error", { url, error: String(error) });
		return undefined;
	}
}

async function fetchMistralUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== "mistral") return null;
	const credential = params.credential;
	if (credential.type !== "api_key" || !credential.apiKey) return null;

	const trimmedBase = params.baseUrl?.trim().replace(/\/+$/, "");
	const baseUrl = trimmedBase ? (/\/v1$/i.test(trimmedBase) ? trimmedBase : `${trimmedBase}/v1`) : DEFAULT_BASE_URL;
	const budgetUrl = `${baseUrl}/billing/budget`;
	// Never send a proxy-scoped key to the shared console origin: the whoami
	// identity read runs only when inference itself targets the official host;
	// proxy deployments degrade to an identity-less report.
	let official = false;
	try {
		official = new URL(baseUrl).origin === "https://api.mistral.ai";
	} catch {
		// Not a parseable URL: no official identity read (the budget read will fail anyway).
	}
	const [budget, subscription, whoami] = await Promise.all([
		getJson(ctx, params, budgetUrl, true),
		getJson(ctx, params, `${baseUrl}/billing/subscription`, false),
		official ? getJson(ctx, params, `${DEFAULT_CONSOLE_ORIGIN}/api/vibe/whoami`, false) : undefined,
	]);
	if (!isRecord(budget)) return null;

	const vibeDetail = budget.vibe_budget;
	const apiDetail = budget.api_budget;
	// Per Vibe's account view, the budget's own `payg_enabled` wins over the
	// subscription's; the API budget falls back to the subscription's API flag.
	// A failed subscription refresh reuses the last known flag so missing data
	// does not turn a usable account into an exhausted one.
	const vibePayg =
		(isRecord(vibeDetail) ? optionalBoolean(vibeDetail.payg_enabled) : undefined) ??
		(isRecord(subscription) ? optionalBoolean(subscription.vibe_payg_enabled) : undefined) ??
		optionalBoolean(ctx.previousReport?.metadata?.vibePaygEnabled);
	const apiPayg =
		(isRecord(apiDetail) ? optionalBoolean(apiDetail.payg_enabled) : undefined) ??
		(isRecord(subscription) ? optionalBoolean(subscription.payg_enabled) : undefined) ??
		optionalBoolean(ctx.previousReport?.metadata?.apiPaygEnabled);
	const limits = [
		budgetLimit({
			id: "mistral:vibe-budget",
			label: "Vibe Budget",
			detail: vibeDetail,
			payg: vibePayg,
			provider: params.provider,
		}),
		budgetLimit({
			id: "mistral:api-budget",
			label: "API Budget",
			detail: apiDetail,
			payg: apiPayg,
			provider: params.provider,
		}),
	].filter(limit => limit !== null);
	if (limits.length === 0) return null;

	const metadata: Record<string, unknown> = { endpoint: budgetUrl };
	const plan = planTitle(subscription);
	if (plan) metadata.subscriptionPlan = plan;
	if (vibePayg !== undefined) metadata.vibePaygEnabled = vibePayg;
	if (apiPayg !== undefined) metadata.apiPaygEnabled = apiPayg;
	// `whoami.customer_id` is the stable workspace identity the billing
	// payloads lack; mapping it lets same-workspace keys dedupe. A transient
	// official probe failure keeps the prior ID instead of splitting the
	// workspace into duplicate account columns.
	const customerId = isRecord(whoami) ? sanitizeCode(whoami.customer_id) : undefined;
	const accountId =
		customerId ?? (official ? sanitizeCode(ctx.previousReport?.metadata?.accountId) : undefined);
	if (accountId) metadata.accountId = accountId;

	return {
		provider: params.provider,
		fetchedAt: Date.now(),
		limits,
		metadata,
		raw: { budget, subscription },
	};
}

export const mistralUsageProvider: UsageProvider = {
	id: "mistral",
	fetchUsage: fetchMistralUsage,
	supports: params => params.provider === "mistral" && params.credential.type === "api_key",
	validatesCredentials: true,
	// A lost budget permission (403/404 after a successful read) is the real
	// state, not a transient failure: never re-serve the stale report.
	retainLastGoodOnFailure: false,
};
