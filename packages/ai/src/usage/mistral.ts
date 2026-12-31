import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import type { UsageFetchContext, UsageFetchParams, UsageLimit, UsageProvider, UsageReport } from "../usage";
import { parseIsoTimestamp, percentUsageAmount, usageStatus, WEEK_MS } from "./shared";

const PROVIDER = "mistral";
/** Login keys authorize only Mistral's first-party billing origin, never an inference gateway. */
const API_BASE_URL = "https://api.mistral.ai/v1";
const REQUEST_TIMEOUT_MS = 3_000;
const SUBSCRIPTION_PATH = "/billing/subscription";
const BUDGET_PATH = "/billing/budget";

/** Billing's plan identifiers and the titles used by the Vibe CLI. */
const PLAN_TITLES: Readonly<Record<string, string>> = {
	FREE: "Free",
	INDIVIDUAL: "Pro",
	MAX: "Max",
	EDU: "Student",
	TEAM: "Team",
};

interface Subscription {
	planLabel?: string;
	paygEnabled?: boolean;
}

interface BudgetWindow {
	name: string;
	usagePercentage: number;
	resetsAt?: number;
}

interface Budget {
	usagePercentage: number;
	included: boolean | null;
	initialBudget: number | null;
	resetsAt?: number;
	paygEnabled?: boolean;
	windows: BudgetWindow[];
}

function supports(params: UsageFetchParams): boolean {
	return (
		params.provider === PROVIDER &&
		params.credential.type === "api_key" &&
		Boolean(params.credential.apiKey) &&
		params.credential.metadata?.source === "login"
	);
}

async function readJson(
	url: string,
	apiKey: string,
	params: UsageFetchParams,
	ctx: UsageFetchContext,
): Promise<unknown | undefined> {
	try {
		const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		const response = await ctx.fetch(url, {
			method: "GET",
			headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
			redirect: "error",
			signal: params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal,
		});
		// Billing is optional on self-hosted platforms. In particular, budget 403
		// means the member lacks see_org_inference_usage, not that the key is bad.
		if (!response.ok) return undefined;
		return await response.json();
	} catch {
		return undefined;
	}
}

function parseSubscription(payload: unknown): Subscription | undefined {
	if (!isRecord(payload) || typeof payload.plan_name !== "string") return undefined;
	const payg = payload.vibe_payg_enabled ?? null;
	if (payg !== null && typeof payg !== "boolean") return undefined;
	const planName = payload.plan_name.trim();
	const planLabel = PLAN_TITLES[planName.toUpperCase()];
	return {
		...(planLabel ? { planLabel } : {}),
		...(payg !== null ? { paygEnabled: payg } : {}),
	};
}

function parseWindow(payload: unknown): BudgetWindow | undefined {
	if (
		!isRecord(payload) ||
		typeof payload.name !== "string" ||
		typeof payload.usage_percentage !== "number" ||
		!Number.isFinite(payload.usage_percentage)
	) {
		return undefined;
	}
	const reset = payload.resets_at ?? null;
	if (reset !== null && typeof reset !== "string") return undefined;
	const resetsAt = parseIsoTimestamp(reset);
	return {
		name: payload.name,
		usagePercentage: payload.usage_percentage,
		...(resetsAt !== undefined ? { resetsAt } : {}),
	};
}

function parseBudget(payload: unknown): Budget | undefined {
	if (!isRecord(payload) || payload.vibe_budget === null || payload.vibe_budget === undefined) return undefined;
	const detail = payload.vibe_budget;
	if (!isRecord(detail) || typeof detail.usage_percentage !== "number" || !Number.isFinite(detail.usage_percentage)) {
		return undefined;
	}
	const included = detail.included ?? null;
	const initialBudget = detail.initial_budget ?? null;
	const reset = detail.reset_at ?? null;
	const payg = detail.payg_enabled ?? null;
	if (
		(included !== null && typeof included !== "boolean") ||
		(initialBudget !== null && (typeof initialBudget !== "number" || !Number.isFinite(initialBudget))) ||
		(reset !== null && typeof reset !== "string") ||
		(payg !== null && typeof payg !== "boolean")
	) {
		return undefined;
	}
	// A malformed window is dropped alone; the monthly budget remains usable.
	const windows = Array.isArray(detail.windows)
		? detail.windows.map(parseWindow).filter(window => window !== undefined)
		: [];
	const resetsAt = parseIsoTimestamp(reset);
	return {
		usagePercentage: detail.usage_percentage,
		included,
		initialBudget,
		...(resetsAt !== undefined ? { resetsAt } : {}),
		...(payg !== null ? { paygEnabled: payg } : {}),
		windows,
	};
}

function limit(
	id: string,
	label: string,
	windowId: "monthly" | "7d",
	usagePercentage: number,
	resetsAt: number | undefined,
): UsageLimit {
	const amount = percentUsageAmount(usagePercentage);
	return {
		id,
		label,
		scope: { provider: PROVIDER, windowId, shared: true },
		window: {
			id: windowId,
			label: windowId === "monthly" ? "Month" : "Week",
			...(windowId === "7d" ? { durationMs: WEEK_MS } : {}),
			...(resetsAt !== undefined ? { resetsAt } : {}),
		},
		amount,
		status: usageStatus(amount.usedFraction),
	};
}

async function fetchMistralUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (!supports(params)) return null;
	const apiKey = params.credential.apiKey;
	if (!apiKey) return null;

	const [subscriptionPayload, budgetPayload] = await Promise.all([
		readJson(`${API_BASE_URL}${SUBSCRIPTION_PATH}`, apiKey, params, ctx),
		readJson(`${API_BASE_URL}${BUDGET_PATH}`, apiKey, params, ctx),
	]);
	const subscription = parseSubscription(subscriptionPayload);
	const budget = parseBudget(budgetPayload);
	if (!budget) return null;
	// `included` is authoritative whenever Billing supplies it. Only older
	// responses without it use the deprecated allowance amount as a boolean.
	const hasAllowance =
		budget.included !== null ? budget.included : budget.initialBudget !== null && budget.initialBudget > 0;
	if (!hasAllowance) return null;

	const limits = [limit("monthly", "Vibe Code monthly allowance", "monthly", budget.usagePercentage, budget.resetsAt)];
	// The top-level budget is the month. Use only the first additional week,
	// as the Vibe view does; other windows are unsupported and month rows would
	// duplicate the total.
	const week = budget.windows.find(window => window.name === "week");
	if (week) {
		limits.push(limit("weekly", "Vibe Code weekly allowance", "7d", week.usagePercentage, week.resetsAt));
	}

	const paygEnabled = budget.paygEnabled ?? subscription?.paygEnabled;
	const metadata: Record<string, unknown> = {
		...(subscription?.planLabel ? { subscriptionPlan: subscription.planLabel } : {}),
		...(paygEnabled !== undefined ? { paygEnabled } : {}),
	};
	return {
		provider: PROVIDER,
		fetchedAt: Date.now(),
		limits,
		metadata,
		...(paygEnabled === true
			? { notes: ["Pay-as-you-go is enabled; usage beyond the included Vibe Code allowance is billed separately."] }
			: {}),
	};
}

/** Vibe subscription billing for browser-login keys, never ordinary Mistral API budgets. */
export const mistralUsageProvider: UsageProvider = {
	id: PROVIDER,
	cacheVersion: 1,
	fetchUsage: fetchMistralUsage,
	supports,
	validatesCredentials: true,
};
