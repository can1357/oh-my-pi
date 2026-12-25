import type { UsageLimit, UsageProvider, UsageReport, UsageWindow } from "@oh-my-pi/pi-ai";
import { mapWithConcurrencyLimit } from "../task/parallel";
import type { AgyAccount } from "./accounts";
import { ensureAccounts, familyOfModel, lastUsedAt, ompLoginMarker } from "./accounts";
import { accountId, provider, readAgy } from "./cli";

export interface UsageBucket {
	id: string;
	window: string;
	remaining_fraction?: number;
	reset_time?: string;
}

export interface UsageGroup {
	name: string;
	buckets: UsageBucket[];
}

export interface UsageCandidate {
	available: boolean;
	expiresAt?: number;
}

interface CachedUsage {
	fetchedAt: number;
	groups?: UsageGroup[];
}

const usageCache = new Map<string, CachedUsage>();
const USAGE_CACHE_MS = 15 * 60_000;
const USAGE_FAILURE_CACHE_MS = 30_000;
const USAGE_PROBE_DEADLINE_MS = 3_000;

export function parseUsageGroups(text: string): UsageGroup[] | null {
	const payload = JSON.parse(text);
	const groups = payload?.command?.data?.groups;
	if (payload?.status !== "SUCCESS" || payload.command?.name !== "usage" || !Array.isArray(groups)) return null;
	const parsed: UsageGroup[] = [];
	for (const group of groups) {
		if (!group || typeof group !== "object" || typeof group.name !== "string" || !Array.isArray(group.buckets))
			continue;
		const buckets: UsageBucket[] = [];
		for (const bucket of group.buckets) {
			if (
				!bucket ||
				typeof bucket !== "object" ||
				typeof bucket.id !== "string" ||
				typeof bucket.window !== "string"
			)
				continue;
			buckets.push({
				id: bucket.id,
				window: bucket.window,
				...(typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
					? { remaining_fraction: bucket.remaining_fraction }
					: {}),
				...(typeof bucket.reset_time === "string" ? { reset_time: bucket.reset_time } : {}),
			});
		}
		parsed.push({ name: group.name, buckets });
	}
	return parsed.length ? parsed : null;
}

export function usageLimits(groups: UsageGroup[], email: string, id = accountId(email)): UsageReport | null {
	const limits: UsageLimit[] = [];
	for (const group of groups) {
		if (!group.name || !Array.isArray(group.buckets)) continue;
		const label = group.name
			.trim()
			.replace(/ models$/i, "")
			.replace(/^claude and gpt$/i, "Claude/GPT");
		if (!label) continue;
		for (const bucket of group.buckets) {
			if (!bucket.id || !bucket.window) continue;
			const fraction = bucket.remaining_fraction;
			const windowId = bucket.window === "weekly" ? "7d" : bucket.window;
			const window: UsageWindow = { id: windowId, label: windowId };
			if (windowId === "7d") window.durationMs = 7 * 86_400_000;
			else if (windowId === "5h") window.durationMs = 5 * 3_600_000;
			const reset = bucket.reset_time ? Date.parse(bucket.reset_time) : NaN;
			if (Number.isFinite(reset)) window.resetsAt = reset;
			const known = typeof fraction === "number" && fraction >= 0 && fraction <= 1;
			limits.push({
				id: bucket.id,
				label,
				scope: { provider, accountId: id, tier: label, shared: true, windowId },
				window,
				amount: known
					? {
							unit: "percent",
							remainingFraction: fraction,
							usedFraction: 1 - fraction,
							remaining: 100 * fraction,
							used: 100 * (1 - fraction),
							limit: 100,
						}
					: { unit: "percent" },
				status: !known ? "unknown" : fraction === 0 ? "exhausted" : fraction <= 0.1 ? "warning" : "ok",
			});
		}
	}
	return limits.length ? { provider, fetchedAt: Date.now(), metadata: { email, accountId: id }, limits } : null;
}

export function usageReport(text: string, email: string, id = accountId(email)): UsageReport | null {
	const groups = parseUsageGroups(text);
	return groups ? usageLimits(groups, email, id) : null;
}

function hasPassedReset(groups: UsageGroup[], now = Date.now()) {
	return groups.some(group =>
		group.buckets.some(bucket => {
			const reset = bucket.reset_time ? Date.parse(bucket.reset_time) : NaN;
			return Number.isFinite(reset) && reset <= now;
		}),
	);
}

export async function usageGroups(
	account: AgyAccount,
	signal?: AbortSignal,
	fresh = false,
	probeSignal = signal,
): Promise<UsageGroup[] | undefined> {
	signal?.throwIfAborted();
	const cached = usageCache.get(account.id);
	if (!fresh && cached) {
		const age = Date.now() - cached.fetchedAt;
		if (cached.groups ? age < USAGE_CACHE_MS && !hasPassedReset(cached.groups) : age < USAGE_FAILURE_CACHE_MS)
			return cached.groups;
	}
	if (probeSignal?.aborted) return undefined;
	let groups: UsageGroup[] | undefined;
	try {
		const text = await readAgy(["usage", "--json"], account.home, probeSignal);
		groups = parseUsageGroups(text) ?? undefined;
	} catch {
		signal?.throwIfAborted();
	}
	usageCache.set(account.id, { fetchedAt: Date.now(), groups });
	return groups;
}

export function invalidateUsage(id: string) {
	usageCache.delete(id);
}

export function usageCandidate(groups: UsageGroup[], model: string): UsageCandidate {
	const thirdParty = familyOfModel(model) === "claude";
	const focused = groups.filter(group => (thirdParty ? /claude|gpt/i.test(group.name) : /gemini/i.test(group.name)));
	const buckets = focused.flatMap(group => group.buckets);
	const points = buckets
		.map(bucket => ({
			remaining:
				typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
					? bucket.remaining_fraction
					: undefined,
			reset: bucket.reset_time ? Date.parse(bucket.reset_time) : NaN,
		}))
		.map(point => ({ remaining: point.remaining, reset: Number.isFinite(point.reset) ? point.reset : undefined }));
	const available = points.every(point => point.remaining === undefined || point.remaining > 0);
	const usableResets = points
		.filter(point => (point.remaining === undefined || point.remaining > 0) && point.reset !== undefined)
		.map(point => point.reset)
		.filter((value): value is number => value !== undefined);
	const allResets = points.map(point => point.reset).filter((value): value is number => value !== undefined);
	return {
		available,
		expiresAt: usableResets.length
			? Math.min(...usableResets)
			: allResets.length
				? Math.min(...allResets)
				: undefined,
	};
}

export async function rateLimitDelay(
	account: AgyAccount,
	model: string,
	signal?: AbortSignal,
): Promise<number | undefined> {
	let groups: UsageGroup[] | undefined;
	try {
		groups = await usageGroups(account, signal, true);
	} catch (error) {
		if (signal?.aborted) throw error;
	}
	if (!groups) return undefined;
	const thirdParty = familyOfModel(model) === "claude";
	const focused = groups.filter(group => (thirdParty ? /claude|gpt/i.test(group.name) : /gemini/i.test(group.name)));
	if (!focused.length) return undefined;
	const buckets = focused.flatMap(group => group.buckets);
	const now = Date.now();
	const points = buckets
		.map(bucket => ({
			remaining:
				typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
					? bucket.remaining_fraction
					: undefined,
			reset: bucket.reset_time ? Date.parse(bucket.reset_time) : NaN,
		}))
		.filter(point => Number.isFinite(point.reset));
	const exhausted = points.filter(point => point.remaining !== undefined && point.remaining <= 0);
	if (!exhausted.length) return undefined;
	const base = Math.max(...exhausted.map(point => point.reset));
	const jitter = 30_000 + Math.floor(Math.random() * 60_000);
	return Math.min(7 * 86_400_000, Math.max(60_000, base - now + jitter));
}

async function probeAccounts(accounts: AgyAccount[], signal?: AbortSignal, fresh = false) {
	const deadline = AbortSignal.timeout(USAGE_PROBE_DEADLINE_MS);
	const probeSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
	const { results } = await mapWithConcurrencyLimit(
		accounts,
		4,
		account => usageGroups(account, signal, fresh, probeSignal),
		fresh ? probeSignal : signal,
	);
	signal?.throwIfAborted();
	return results;
}

export async function rankAccounts(accounts: AgyAccount[], model: string, signal?: AbortSignal): Promise<AgyAccount[]> {
	const results = await probeAccounts(accounts, signal);
	const ranked = accounts.map((account, index) => {
		const groups = results[index];
		return {
			account,
			candidate: groups ? usageCandidate(groups, model) : { available: true, expiresAt: undefined },
			used: lastUsedAt(account.id),
		};
	});
	return ranked
		.sort((a, b) => {
			if (a.candidate.available !== b.candidate.available) return a.candidate.available ? -1 : 1;
			const expiryA = a.candidate.expiresAt ?? Number.POSITIVE_INFINITY;
			const expiryB = b.candidate.expiresAt ?? Number.POSITIVE_INFINITY;
			if (expiryA !== expiryB) return expiryA - expiryB;
			return b.used - a.used;
		})
		.map(item => item.account);
}

export const nativeUsage: UsageProvider = {
	id: provider,
	cacheVersion: 1,
	onDemandOnly: true,
	retainLastGoodOnFailure: false,
	async fetchUsage({ provider: requested, credential, signal }) {
		if (requested !== provider) return null;
		const accounts = await ensureAccounts();
		if (credential.type === "oauth") {
			const id = credential.accountId?.trim();
			const email = credential.email?.trim().toLowerCase();
			if (!id && !email) return null;
			const account = accounts.find(item => (!id || item.id === id) && (!email || item.email === email));
			if (!account) return null;
			const groups = await usageGroups(account, signal, true);
			return groups ? usageLimits(groups, account.email, account.id) : null;
		}

		// Before /login, OMP has one registration key for all CLI accounts and their history.
		if (await Bun.file(ompLoginMarker).exists()) return null;
		const results = await probeAccounts(accounts, signal, true);
		const limits: UsageLimit[] = [];
		const identities: string[] = [];
		for (const [index, account] of accounts.entries()) {
			const groups = results[index];
			const report = groups ? usageLimits(groups, account.email, account.id) : null;
			const tag = accounts.length > 1 ? `#${index + 1} ` : "";
			identities.push(`${tag}${account.email}${report ? "" : " (unavailable)"}`);
			if (!report) continue;
			for (const limit of report.limits) {
				if (tag) {
					limit.label = tag + limit.label;
					limit.scope.tier = limit.label;
				}
				limits.push(limit);
			}
		}
		if (!limits.length) return null;
		const metadata =
			accounts.length === 1
				? { email: accounts[0].email, accountId: accounts[0].id }
				: { accountId: identities.join(" · ") };
		return { provider, fetchedAt: Date.now(), limits, metadata };
	},
};
