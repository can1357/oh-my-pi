import { providerBaseUrl } from "@oh-my-pi/pi-catalog/compat/providers";
import { ptree } from "@oh-my-pi/pi-utils";
import { ProviderHttpError } from "../error/classes";
import type {
	CredentialRankingStrategy,
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
} from "../usage";
import { isRecord } from "../utils";
import { DAY_MS, HOUR_MS, parseIsoTimestamp, percentUsageAmount, throwOnUsageAuthFailure, usageStatus } from "./shared";

const PROVIDER = "fireworks-nexus";
const DEFAULT_ORIGIN = "https://api.fireworks.ai";
const REQUEST_TIMEOUT_MS = 10_000;
const MONTH_MS = 30 * DAY_MS;
const FIVE_HOURS_MS = 5 * HOUR_MS;
const USER_RESOURCE_NAME_RE = /^accounts\/([^/\s]+)\/users\/([^/\s]+)$/;

interface ParsedUserResource {
	userName: string;
	accountId: string;
	userId: string;
}

function parseUserResourceName(value: unknown): ParsedUserResource | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	const match = USER_RESOURCE_NAME_RE.exec(trimmed);
	if (!match) return null;
	return { userName: trimmed, accountId: match[1], userId: match[2] };
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function formatPlanLabel(raw: unknown): string | undefined {
	const value = nonEmptyString(raw);
	if (!value) return undefined;
	return value
		.toLowerCase()
		.split(/[_\s-]+/)
		.filter(Boolean)
		.map(part => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

function resolveOrigin(baseUrl: string | undefined): string {
	const candidate = baseUrl?.trim() || providerBaseUrl(PROVIDER) || DEFAULT_ORIGIN;
	try {
		return new URL(candidate).origin;
	} catch {
		return DEFAULT_ORIGIN;
	}
}

async function resolveUserResource(
	origin: string,
	token: string,
	params: UsageFetchParams,
	ctx: UsageFetchContext,
	signal: AbortSignal | undefined,
): Promise<{ user: ParsedUserResource; email?: string } | null> {
	const direct = parseUserResourceName(params.credential.accountId);
	if (direct) {
		return { user: direct, email: nonEmptyString(params.credential.email) };
	}

	const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };
	const verifyResponse = await ctx.fetch(`${origin}/verifyApiKey`, { headers, signal });
	if (!verifyResponse.ok) {
		throwOnUsageAuthFailure(verifyResponse, "Fireworks Nexus");
		ctx.logger?.warn("Fireworks Nexus key verification failed", { status: verifyResponse.status });
		return null;
	}

	const accountId =
		verifyResponse.headers
			.get("x-fireworks-account-id")
			?.trim()
			.replace(/^accounts\//, "") ?? "";
	const email = verifyResponse.headers.get("x-fireworks-developer-email")?.trim() ?? "";
	if (!accountId || !email) {
		ctx.logger?.debug("Fireworks Nexus key verification omitted account or developer email");
		return null;
	}

	const query = new URLSearchParams({ filter: `email="${email}"`, pageSize: "2" });
	const usersUrl = `${origin}/v1/accounts/${encodeURIComponent(accountId)}/users?${query}`;
	const usersResponse = await ctx.fetch(usersUrl, { headers, signal });
	if (!usersResponse.ok) {
		throwOnUsageAuthFailure(usersResponse, "Fireworks Nexus");
		ctx.logger?.warn("Fireworks Nexus user lookup failed", { status: usersResponse.status });
		return null;
	}

	const usersBody: unknown = await usersResponse.json();
	if (!isRecord(usersBody) || !Array.isArray(usersBody.users)) return null;
	const matches = usersBody.users
		.map(entry => (isRecord(entry) ? parseUserResourceName(entry.name) : null))
		.filter((entry): entry is ParsedUserResource => entry !== null);
	if (matches.length !== 1) return null;
	return { user: matches[0], email };
}

function parseWindowLimit(
	raw: unknown,
	spec: { id: string; windowId: "5h" | "monthly"; label: string; windowLabel: string; defaultDurationMs: number },
	accountId: string,
): UsageLimit | null {
	if (!isRecord(raw)) return null;
	const usedPercent = typeof raw.usedPercent === "number" && Number.isFinite(raw.usedPercent) ? raw.usedPercent : null;
	if (usedPercent === null) return null;

	const startMs = parseIsoTimestamp(raw.startTime);
	const resetsAt =
		parseIsoTimestamp(raw.endTime) ?? parseIsoTimestamp(raw.resetTime) ?? parseIsoTimestamp(raw.resetsAt);
	const durationMs =
		startMs !== undefined && resetsAt !== undefined && resetsAt > startMs
			? resetsAt - startMs
			: spec.defaultDurationMs;
	const amount = percentUsageAmount(usedPercent);

	return {
		id: spec.id,
		label: spec.label,
		scope: {
			provider: PROVIDER,
			accountId,
			windowId: spec.windowId,
			shared: true,
		},
		window: {
			id: spec.windowId,
			label: spec.windowLabel,
			durationMs,
			...(resetsAt !== undefined ? { resetsAt } : {}),
		},
		amount,
		status: usageStatus(amount.usedFraction),
	};
}

function selectActivePlanLabel(payload: unknown): string | undefined {
	if (!isRecord(payload) || !Array.isArray(payload.nexusPlans) || payload.nexusPlans.length === 0) {
		return undefined;
	}
	const plans = payload.nexusPlans.filter(isRecord);
	const active =
		plans.find(plan => plan.state === "ACTIVE" || plan.state === "CANCELING") ??
		plans.find(plan => plan.state !== "ENDED") ??
		plans[0];
	if (!active) return undefined;
	return formatPlanLabel(active.level) ?? formatPlanLabel(active.tier);
}

async function fetchPlanLabel(
	origin: string,
	accountId: string,
	headers: Record<string, string>,
	ctx: UsageFetchContext,
	signal: AbortSignal | undefined,
): Promise<string | undefined> {
	try {
		const response = await ctx.fetch(`${origin}/v1/accounts/${encodeURIComponent(accountId)}/nexusPlans`, {
			headers,
			signal,
		});
		if (!response.ok) return undefined;
		return selectActivePlanLabel(await response.json());
	} catch {
		return undefined;
	}
}

async function fetchFireworksNexusUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== PROVIDER) return null;
	const { credential } = params;
	const token = credential.type === "oauth" ? credential.accessToken : credential.apiKey;
	if (!token) return null;
	const nowMs = Date.now();
	if (credential.type === "oauth" && credential.expiresAt !== undefined && credential.expiresAt <= nowMs) {
		ctx.logger?.debug("Fireworks Nexus token expired; skipping usage probe");
		return null;
	}

	const origin = resolveOrigin(params.baseUrl);
	const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };
	const signal = ptree.combineSignals(params.signal, REQUEST_TIMEOUT_MS);

	try {
		const resolved = await resolveUserResource(origin, token, params, ctx, signal);
		if (!resolved) return null;

		const { user, email } = resolved;
		const usageUrl = `${origin}/v1/accounts/${encodeURIComponent(user.accountId)}/users/${encodeURIComponent(user.userId)}/nexusPlanUsage`;
		const [usageResponse, plan] = await Promise.all([
			ctx.fetch(usageUrl, { headers, signal }),
			fetchPlanLabel(origin, user.accountId, headers, ctx, signal),
		]);

		if (!usageResponse.ok) {
			throwOnUsageAuthFailure(usageResponse, "Fireworks Nexus");
			// 404 indicates a Fireworks key without an active Nexus plan to meter.
			if (usageResponse.status === 404) {
				ctx.logger?.debug("Fireworks Nexus account has no active plan to meter");
				return null;
			}
			ctx.logger?.warn("Fireworks Nexus usage fetch failed", { status: usageResponse.status });
			return null;
		}

		const payload: unknown = await usageResponse.json();
		if (!isRecord(payload)) return null;

		const limits: UsageLimit[] = [];
		const sessionLimit = parseWindowLimit(
			payload.rollingWindow,
			{
				id: `${PROVIDER}:5h`,
				windowId: "5h",
				label: "5-hour window",
				windowLabel: "5 Hour",
				defaultDurationMs: FIVE_HOURS_MS,
			},
			user.userName,
		);
		if (sessionLimit) limits.push(sessionLimit);

		const monthlyLimit = parseWindowLimit(
			payload.monthly,
			{
				id: `${PROVIDER}:monthly`,
				windowId: "monthly",
				label: "Monthly limit",
				windowLabel: "Monthly",
				defaultDurationMs: MONTH_MS,
			},
			user.userName,
		);
		if (monthlyLimit) limits.push(monthlyLimit);

		if (limits.length === 0) return null;

		const overageStatus = nonEmptyString(payload.overageStatus);
		return {
			provider: PROVIDER,
			fetchedAt: Date.now(),
			limits,
			metadata: {
				accountId: user.userName,
				...(email ? { email } : {}),
				...(plan ? { subscriptionPlan: plan } : {}),
				...(overageStatus ? { overageStatus } : {}),
				endpoint: usageUrl,
			},
			raw: payload,
		};
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("Fireworks Nexus usage fetch error", {
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}

export const fireworksNexusUsageProvider: UsageProvider = {
	id: PROVIDER,
	fetchUsage: fetchFireworksNexusUsage,
	supports: params =>
		params.provider === PROVIDER &&
		(params.credential.type === "oauth" ? Boolean(params.credential.accessToken) : Boolean(params.credential.apiKey)),
	validatesCredentials: true,
};

/** Ranks Fireworks Nexus credentials by 5-hour rolling window (when present) and monthly allowance. */
export const fireworksNexusRankingStrategy: CredentialRankingStrategy = {
	findWindowLimits: report => ({
		primary: report.limits.find(limit => limit.window?.id === "5h"),
		secondary: report.limits.find(limit => limit.window?.id === "monthly"),
	}),
	scopeLimits: report => report.limits.filter(limit => limit.window?.id === "5h" || limit.window?.id === "monthly"),
	windowDefaults: {
		primaryMs: FIVE_HOURS_MS,
		secondaryMs: MONTH_MS,
	},
};
