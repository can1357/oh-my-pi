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
const LABEL = "Fireworks Nexus";
const REQUEST_TIMEOUT_MS = 10_000;
const MONTH_MS = 30 * DAY_MS;
const FIVE_HOURS_MS = 5 * HOUR_MS;
const USER_RESOURCE_RE = /^accounts\/[^/\s]+\/users\/[^/\s]+$/;

interface NexusUser {
	/** `accounts/{account}/users/{user}` */
	resource: string;
	email?: string;
}

/** GET `url` as JSON; undefined on a non-auth HTTP failure, throws on 401/403. */
type GetJson = (url: string) => Promise<unknown>;

/** The user an API key belongs to: browser sign-in stores it, a pasted or env key has to look itself up. */
async function resolveUser(
	origin: string,
	headers: Record<string, string>,
	getJson: GetJson,
	params: UsageFetchParams,
	ctx: UsageFetchContext,
	signal: AbortSignal | undefined,
): Promise<NexusUser | null> {
	const { accountId, email: storedEmail } = params.credential;
	if (accountId && USER_RESOURCE_RE.test(accountId)) return { resource: accountId, email: storedEmail };

	// The answer is in the response headers; the body is irrelevant.
	const verified = await ctx.fetch(`${origin}/verifyApiKey`, { headers, signal });
	if (!verified.ok) {
		throwOnUsageAuthFailure(verified, LABEL);
		return null;
	}
	const account = verified.headers.get("x-fireworks-account-id")?.replace(/^accounts\//, "");
	const email = verified.headers.get("x-fireworks-developer-email");
	if (!account || !email) return null;

	const query = new URLSearchParams({ filter: `email="${email}"`, pageSize: "2" });
	const body = await getJson(`${origin}/v1/accounts/${account}/users?${query}`);
	// An ambiguous match could meter somebody else's plan.
	if (!isRecord(body) || !Array.isArray(body.users) || body.users.length !== 1) return null;
	const resource: unknown = isRecord(body.users[0]) ? body.users[0].name : undefined;
	return typeof resource === "string" && USER_RESOURCE_RE.test(resource) ? { resource, email } : null;
}

function parseWindow(
	raw: unknown,
	window: { id: string; label: string; durationMs: number; durationApproximate?: boolean },
	label: string,
	accountId: string,
): UsageLimit | null {
	if (!isRecord(raw) || typeof raw.usedPercent !== "number") return null;
	const amount = percentUsageAmount(raw.usedPercent);
	return {
		id: `${PROVIDER}:${window.id}`,
		label,
		scope: { provider: PROVIDER, accountId, windowId: window.id, shared: true },
		window: { ...window, resetsAt: parseIsoTimestamp(raw.endTime) },
		amount,
		status: usageStatus(amount.usedFraction),
	};
}

/** `ULTRA` → `Ultra`, from the account's running plan. */
function planLabel(body: unknown): string | undefined {
	if (!isRecord(body) || !Array.isArray(body.nexusPlans)) return undefined;
	const plan = body.nexusPlans.find(
		entry => isRecord(entry) && (entry.state === "ACTIVE" || entry.state === "CANCELING"),
	);
	const level: unknown = plan?.level ?? plan?.tier;
	return typeof level === "string" && level ? level[0].toUpperCase() + level.slice(1).toLowerCase() : undefined;
}

async function fetchFireworksNexusUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	const { credential } = params;
	const token = credential.type === "oauth" ? credential.accessToken : credential.apiKey;
	if (!token) return null;
	if (credential.type === "oauth" && credential.expiresAt !== undefined && credential.expiresAt <= Date.now()) {
		return null;
	}

	const baseUrl = params.baseUrl || providerBaseUrl(PROVIDER);
	const origin = baseUrl && URL.parse(baseUrl)?.origin;
	if (!origin) return null;
	const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };
	const signal = ptree.combineSignals(params.signal, REQUEST_TIMEOUT_MS);
	const getJson: GetJson = async url => {
		const response = await ctx.fetch(url, { headers, signal });
		if (response.ok) return response.json();
		throwOnUsageAuthFailure(response, LABEL);
		// A key without a Nexus plan answers 404 here.
		ctx.logger?.debug("Fireworks Nexus usage request failed", { url, status: response.status });
		return undefined;
	};

	try {
		const user = await resolveUser(origin, headers, getJson, params, ctx, signal);
		if (!user) return null;
		const { resource, email } = user;
		const endpoint = `${origin}/v1/${resource}/nexusPlanUsage`;
		const [usage, subscriptionPlan] = await Promise.all([
			getJson(endpoint),
			// The plan name is decoration: failing to read it must not cost the meter.
			getJson(`${origin}/v1/${resource.slice(0, resource.indexOf("/users/"))}/nexusPlans`).then(
				planLabel,
				() => undefined,
			),
		]);
		if (!isRecord(usage)) return null;

		const limits = [
			parseWindow(
				usage.rollingWindow,
				{ id: "5h", label: "5 Hour", durationMs: FIVE_HOURS_MS },
				"5-hour window",
				resource,
			),
			parseWindow(
				usage.monthly,
				{ id: "monthly", label: "Monthly", durationMs: MONTH_MS, durationApproximate: true },
				"Monthly limit",
				resource,
			),
		].filter(limit => limit !== null);
		if (limits.length === 0) return null;
		return {
			provider: PROVIDER,
			fetchedAt: Date.now(),
			limits,
			metadata: { accountId: resource, email, subscriptionPlan, endpoint },
			raw: usage,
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
	cacheVersion: 1,
	fetchUsage: fetchFireworksNexusUsage,
	supports: ({ provider, credential }) =>
		provider === PROVIDER && Boolean(credential.type === "oauth" ? credential.accessToken : credential.apiKey),
	validatesCredentials: true,
};

/** Ranks Fireworks Nexus credentials by 5-hour rolling window (when present) and monthly allowance. */
export const fireworksNexusRankingStrategy: CredentialRankingStrategy = {
	findWindowLimits: report => ({
		primary: report.limits.find(limit => limit.window?.id === "5h"),
		secondary: report.limits.find(limit => limit.window?.id === "monthly"),
	}),
	windowDefaults: { primaryMs: FIVE_HOURS_MS, secondaryMs: MONTH_MS },
};
