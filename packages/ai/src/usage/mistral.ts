import { isRecord, toNumber } from "@oh-my-pi/pi-catalog/utils";
import { ptree } from "@oh-my-pi/pi-utils";
import type { UsageFetchContext, UsageFetchParams, UsageLimit, UsageProvider } from "../usage";
import {
	buildUsageAmount,
	HOUR_MS,
	parseIsoTimestamp,
	percentUsageAmount,
	throwOnUsageAuthFailure,
	usageStatus,
	WEEK_MS,
} from "./shared";

const PROVIDER = "mistral";
const ORIGIN = "https://api.mistral.ai";
const BILLING = `${ORIGIN}/v1/billing`;
const SUBSCRIPTION_TIMEOUT_MS = 1_500;

function supports({ provider, credential, baseUrl }: UsageFetchParams): boolean {
	return (
		provider === PROVIDER &&
		credential.type === "api_key" &&
		!!credential.apiKey &&
		(!baseUrl || URL.parse(baseUrl)?.origin === ORIGIN)
	);
}

async function budget(ctx: UsageFetchContext, init: RequestInit): Promise<unknown> {
	const response = await ctx.fetch(`${BILLING}/budget`, init);
	// A 403 can mean no billing permission or no assigned seat, not an invalid inference key.
	if (response.status === 401) throwOnUsageAuthFailure(response, "Mistral");
	if (response.status === 429) ctx.onRateLimit?.(response.headers.get("retry-after"));
	return response.ok ? response.json() : null;
}

async function subscription(ctx: UsageFetchContext, init: RequestInit): Promise<Record<string, unknown> | undefined> {
	try {
		const response = await ctx.fetch(`${BILLING}/subscription`, {
			...init,
			signal: ptree.combineSignals(init.signal, SUBSCRIPTION_TIMEOUT_MS),
		});
		if (!response.ok) return undefined;
		const plan: unknown = await response.json();
		return isRecord(plan) ? plan : undefined;
	} catch (error) {
		// A shorter caller deadline can expire after the budget has already arrived.
		const reason: unknown = init.signal?.reason;
		if (!(reason instanceof DOMException && reason.name === "TimeoutError")) init.signal?.throwIfAborted();
		ctx.logger?.debug("Mistral subscription unavailable", {
			reason: error instanceof Error ? error.name : "unknown",
		});
		return undefined;
	}
}

// Distinct month IDs keep Vibe and API capacity separate even when they reset together.
const meters = {
	api: { id: "api-monthly", label: "Included API usage", tier: "API", durationMs: undefined },
	vibe: { id: "vibe-monthly", label: "Included Vibe Code usage", tier: "Vibe Code", durationMs: undefined },
	week: {
		id: "vibe-7d",
		label: "Included Vibe Code usage (Weekly)",
		tier: "Vibe Code",
		durationMs: WEEK_MS,
	},
	"5h": {
		id: "vibe-5h",
		label: "Included Vibe Code usage (5 Hour)",
		tier: "Vibe Code",
		durationMs: 5 * HOUR_MS,
	},
};

function addLimit(limits: UsageLimit[], meter: keyof typeof meters, data: Record<string, unknown>, payg?: unknown) {
	const monthly = meter === "api" || meter === "vibe";
	const allocation = toNumber(monthly ? data.initial_budget : data.amount);
	const percent = toNumber(data.usage_percentage);
	if (allocation === undefined || allocation <= 0 || percent === undefined) return undefined;
	const { id, label, tier, durationMs } = meters[meter];
	const resetsAt = parseIsoTimestamp(monthly ? data.reset_at : data.resets_at);
	const amount = percentUsageAmount(percent);
	const limit = {
		id,
		label,
		scope: { provider: PROVIDER, tier, windowId: id },
		window: { id, label, durationMs, resetsAt },
		amount,
		status: usageStatus(amount.usedFraction),
		notes: [`${Math.round(amount.remaining! * 10) / 10}% left`],
	} satisfies UsageLimit;
	if (monthly) {
		addMonthlySpend(limit, data);
		limit.notes.push(`${tier} pay-as-you-go: ${typeof payg !== "boolean" ? "unknown" : payg ? "enabled" : "off"}`);
	}
	limits.push(limit);
}

function addMonthlySpend(limit: UsageLimit, budget: Record<string, unknown>): void {
	// Only report billed units from the window, never back-calculate from a rounded percentage.
	if (!Array.isArray(budget.windows)) return;
	const month = budget.windows.find(entry => isRecord(entry) && entry.name === "month");
	if (!isRecord(month)) return;
	const used = toNumber(month.used);
	const total = toNumber(month.amount);
	if (used === undefined || used < 0 || total === undefined || total <= 0) return;
	if (budget.currency === "USD") {
		limit.amount = buildUsageAmount({
			used,
			limit: total,
			remaining: Math.max(0, total - used),
			usedFraction: limit.amount.usedFraction,
			unit: "usd",
		});
	} else if (typeof budget.currency === "string" && /^[A-Z]{3}$/.test(budget.currency)) {
		limit.notes?.push(`${used.toFixed(2)} / ${total.toFixed(2)} ${budget.currency}`);
	}
}

export const mistralUsageProvider: UsageProvider = {
	id: PROVIDER,
	cacheVersion: 4,
	supports,
	async fetchUsage(params, ctx) {
		if (!supports(params)) return null;
		const init = {
			headers: { Authorization: `Bearer ${params.credential.apiKey}`, Accept: "application/json" },
			signal: params.signal,
		};
		const [body, plan] = await Promise.all([budget(ctx, init), subscription(ctx, init)]);
		if (!isRecord(body)) return null;
		const limits: UsageLimit[] = [];
		const { vibe_budget: vibe, api_budget: api } = body;
		if (isRecord(vibe)) {
			addLimit(limits, "vibe", vibe, plan?.vibe_payg_enabled ?? vibe.payg_enabled);
			if (Array.isArray(vibe.windows)) {
				for (const name of ["week", "5h"] as const) {
					const window = vibe.windows.find(entry => isRecord(entry) && entry.name === name);
					if (window) addLimit(limits, name, window);
				}
			}
		}
		// The budget's payg_enabled only describes Vibe. API overage is a separate subscription setting.
		if (isRecord(api)) addLimit(limits, "api", api, plan?.payg_enabled);
		if (!limits.length) return null;
		return {
			provider: PROVIDER,
			fetchedAt: Date.now(),
			limits,
			...(typeof plan?.plan_name === "string" && { metadata: { subscriptionPlan: plan.plan_name } }),
		};
	},
};
