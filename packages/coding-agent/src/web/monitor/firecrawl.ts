/**
 * Firecrawl monitoring (`/v2/monitor`): page diffs for known URLs (`scrape`
 * targets) or new web results for a query (`search` targets), on a cron
 * schedule. Each check bills the underlying scrape/search credits.
 */
import { asRecord } from "@oh-my-pi/pi-utils";
import { resolveFirecrawlUrl } from "../firecrawl";
import {
	listRecords,
	type MonitorBackend,
	type MonitorEvent,
	MonitorApiError,
	type MonitorFrequency,
	type MonitorLink,
	type MonitorRequestContext,
	type MonitorSummary,
	monitorRequest,
	records,
	str,
	unconfirmedDelete,
} from "./types";

const DIFF_CHARS_PER_PAGE = 1_200;
/** Largest page-result batch `GET /monitor/{id}/checks/{checkId}` returns per request. */
const PAGE_RESULTS_LIMIT = 100;
/** Changed pages reported per check; the rest are counted, not fetched. */
const MAX_PAGES_PER_CHECK = 100;
/** Diff text across one `events` result, so a busy crawl monitor cannot flood the context. */
const MAX_DIFF_CHARS_TOTAL = 20_000;
const CHANGE_KEYS = ["new", "changed", "removed", "error"] as const;

function headers(ctx: MonitorRequestContext): Record<string, string> {
	return { Authorization: `Bearer ${ctx.apiKey}` };
}

/**
 * Cron for a check interval. Cron steps restart every day and month, so only
 * hour steps that divide a day, a day and a week repeat at an even interval.
 */
export function firecrawlCron(frequency: MonitorFrequency): string {
	const { hours } = frequency;
	if (hours === 1) return "0 * * * *";
	if (hours < 24 && 24 % hours === 0) return `0 */${hours} * * *`;
	if (hours === 24) return "0 0 * * *";
	if (hours === 24 * 7) return "0 0 * * 0";
	throw new MonitorApiError(
		"firecrawl",
		`Firecrawl schedules are UTC crons that only repeat evenly every 1h, 2h, 3h, 4h, 6h, 8h, 12h, 1d or 1w; got ${frequency.text}.`,
	);
}

/** Recency window for search targets: the smallest allowed window that covers one interval. */
function searchWindow(hours: number): string {
	if (hours <= 1) return "1h";
	if (hours <= 6) return "6h";
	if (hours <= 24) return "24h";
	return "7d";
}

function describeTargets(value: unknown): string {
	const parts: string[] = [];
	for (const target of records(value)) {
		const queries = Array.isArray(target.queries) ? target.queries : Array.isArray(target.urls) ? target.urls : [];
		for (const item of queries) if (typeof item === "string") parts.push(item);
		const url = str(target.url);
		if (url) parts.push(url);
	}
	return parts.join(", ");
}

function toSummary(value: unknown): MonitorSummary {
	const monitor = asRecord(value);
	const id = str(monitor?.id);
	if (!monitor || !id) throw new MonitorApiError("firecrawl", "Firecrawl monitor response is missing an id.");
	return {
		provider: "firecrawl",
		id,
		name: str(monitor.name),
		status: str(monitor.status) ?? "unknown",
		target: describeTargets(monitor.targets),
		schedule: str(asRecord(monitor.schedule)?.cron),
		createdAt: str(monitor.createdAt),
		lastRunAt: str(monitor.lastRunAt),
		nextRunAt: str(monitor.nextRunAt),
	};
}

/** Firecrawl pages by offset; anything else is a cursor from another provider. */
function pageOffset(cursor: string | undefined): number {
	if (!cursor) return 0;
	if (!/^\d+$/.test(cursor)) throw new MonitorApiError("firecrawl", `Invalid Firecrawl cursor "${cursor}".`);
	return Number(cursor);
}

/** Page statuses other than `same` that the check summary counts, in report order. */
function changeCounts(summary: Record<string, unknown> | null): { status: string; count: number }[] {
	const counts: { status: string; count: number }[] = [];
	for (const status of CHANGE_KEYS) {
		const count = summary?.[status];
		if (typeof count === "number" && count > 0) counts.push({ status, count });
	}
	return counts;
}

/**
 * Yields page results of a check with `status`, following `next` until `budget` pages or a repeated cursor.
 * Pages of earlier batches are already delivered when a later request fails.
 */
async function* checkPages(
	checkUrl: string,
	status: string,
	budget: number,
	ctx: MonitorRequestContext,
): AsyncGenerator<Record<string, unknown>> {
	const first = new URL(checkUrl);
	first.searchParams.set("status", status);
	first.searchParams.set("limit", String(Math.min(PAGE_RESULTS_LIMIT, budget)));
	let left = budget;
	// A running check's cursor can point back at an earlier page until more pages land.
	const seen = new Set<string>();
	let next: string | undefined = first.toString();
	while (next && !seen.has(next) && left > 0) {
		seen.add(next);
		const payload = asRecord(await monitorRequest("firecrawl", ctx, "GET", next, headers(ctx)));
		const data = asRecord(payload?.data);
		const batch = records(data?.pages).slice(0, left);
		left -= batch.length;
		yield* batch;
		next = str(payload?.next) ?? str(data?.next);
	}
}

function pageEvent(page: Record<string, unknown>): { link: MonitorLink; diff?: string } | undefined {
	const url = str(page.url);
	const status = str(page.status);
	if (!url || status === "same") return undefined;
	const judgment = asRecord(page.judgment);
	const verdict = judgment?.meaningful === false ? `${status}, not meaningful` : status;
	const reason = str(judgment?.reason) ?? str(page.error);
	const diff = str(asRecord(page.diff)?.text);
	return {
		link: { url, title: str(asRecord(page.metadata)?.title), note: reason ? `${verdict}: ${reason}` : verdict },
		diff: diff && diff.length > DIFF_CHARS_PER_PAGE ? `${diff.slice(0, DIFF_CHARS_PER_PAGE)}…` : diff,
	};
}

export const firecrawlMonitorBackend: MonitorBackend = {
	provider: "firecrawl",

	async create(spec, ctx) {
		const urls = spec.urls?.filter(url => url.trim()) ?? [];
		if (!urls.length && !spec.query) {
			throw new MonitorApiError("firecrawl", "Firecrawl monitors need `urls` to diff or a `query` to search.");
		}
		if (urls.length && spec.query && spec.goal) {
			throw new MonitorApiError(
				"firecrawl",
				"With `urls`, `query` only serves as the goal; pass `query` or `goal`, not both.",
			);
		}
		const goal = spec.goal ?? spec.query;
		const target = urls.length
			? { type: "scrape", urls }
			: { type: "search", queries: [spec.query], searchWindow: searchWindow(spec.frequency.hours) };
		const body: Record<string, unknown> = {
			name: (spec.name ?? spec.query ?? urls[0] ?? "omp monitor").slice(0, 100),
			schedule: { cron: firecrawlCron(spec.frequency), timezone: "UTC" },
			targets: [target],
		};
		if (goal) body.goal = goal;
		if (spec.webhookUrl) body.webhook = { url: spec.webhookUrl };
		const payload = asRecord(
			await monitorRequest("firecrawl", ctx, "POST", resolveFirecrawlUrl("/monitor"), headers(ctx), body),
		);
		return toSummary(payload?.data);
	},

	async list(ctx, page) {
		const offset = pageOffset(page.cursor);
		const url = new URL(resolveFirecrawlUrl("/monitor"));
		url.searchParams.set("limit", String(page.limit));
		url.searchParams.set("offset", String(offset));
		const payload = asRecord(await monitorRequest("firecrawl", ctx, "GET", url.toString(), headers(ctx)));
		const items = listRecords("firecrawl", payload, "data").map(toSummary);
		return { items, nextCursor: items.length === page.limit ? String(offset + page.limit) : undefined };
	},

	async events(id, ctx, page) {
		const offset = pageOffset(page.cursor);
		const base = resolveFirecrawlUrl(`/monitor/${encodeURIComponent(id)}/checks`);
		const url = new URL(base);
		url.searchParams.set("limit", String(page.limit));
		url.searchParams.set("offset", String(offset));
		const payload = asRecord(await monitorRequest("firecrawl", ctx, "GET", url.toString(), headers(ctx)));
		const checks = listRecords("firecrawl", payload, "data");
		const items: MonitorEvent[] = [];
		let diffBudget = MAX_DIFF_CHARS_TOTAL;
		let stopLoading = false;
		// Sequential on purpose: one tool call must not fan out into hundreds of concurrent requests.
		for (const check of checks) {
			const checkId = str(check.id) ?? "";
			const counts = changeCounts(asRecord(check.summary));
			const event: MonitorEvent = {
				id: checkId,
				date: str(check.finishedAt) ?? str(check.startedAt) ?? str(check.scheduledFor),
				status: str(check.status),
				text:
					str(check.error) ??
					(counts.length ? counts.map(({ status, count }) => `${count} ${status}`).join(", ") : undefined),
				links: [],
			};
			items.push(event);
			if (!counts.length || !checkId) continue;
			// Only checks that found something are worth more calls, and only for the statuses they counted:
			// `same` pages would use up the page batches.
			const checkUrl = `${base}/${encodeURIComponent(checkId)}`;
			const diffs: string[] = [];
			let omittedDiffs = 0;
			if (stopLoading) {
				diffs.push("Pages not loaded: stopped after the failure on an earlier check.");
			} else {
				try {
					for (const { status } of counts) {
						const budget = MAX_PAGES_PER_CHECK - event.links.length;
						if (budget <= 0) break;
						for await (const page of checkPages(checkUrl, status, budget, ctx)) {
							const changed = pageEvent(page);
							if (!changed) continue;
							event.links.push(changed.link);
							if (!changed.diff) continue;
							if (changed.diff.length > diffBudget) {
								omittedDiffs++;
								continue;
							}
							diffBudget -= changed.diff.length;
							diffs.push(`${changed.link.url}\n${changed.diff}`);
						}
					}
				} catch (err) {
					if (ctx.signal?.aborted) throw err;
					diffs.push(`Pages not loaded: ${err instanceof Error ? err.message : String(err)}`);
					// A rate limit, timeout or network failure would hit the remaining checks too.
					stopLoading = !(err instanceof MonitorApiError) || err.statusCode === 429;
				}
			}
			if (omittedDiffs) diffs.push(`${omittedDiffs} more diffs not shown.`);
			const total = counts.reduce((sum, { count }) => sum + count, 0);
			if (total > event.links.length) diffs.push(`${total - event.links.length} more pages not shown.`);
			if (diffs.length) event.text = [event.text, ...diffs].filter(Boolean).join("\n\n");
		}
		return { items, nextCursor: checks.length === page.limit ? String(offset + page.limit) : undefined };
	},

	async delete(id, ctx) {
		const payload = await monitorRequest(
			"firecrawl",
			ctx,
			"DELETE",
			resolveFirecrawlUrl(`/monitor/${encodeURIComponent(id)}`),
			headers(ctx),
		);
		if (asRecord(payload)?.success !== true) throw unconfirmedDelete("firecrawl", id, payload);
	},
};
