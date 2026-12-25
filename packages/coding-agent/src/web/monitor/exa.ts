/**
 * Exa Monitors API (`/monitors`). Creates search monitors: a scheduled Exa
 * search that keeps only results earlier runs did not return. URL monitors
 * made elsewhere can be listed, read and deleted. Exa requires a webhook
 * receiver on every monitor; run output stays readable through the runs endpoint.
 */
import { asRecord } from "@oh-my-pi/pi-utils";
import {
	contentText,
	listRecords,
	type MonitorBackend,
	MonitorApiError,
	type MonitorEvent,
	type MonitorLink,
	type MonitorRequestContext,
	type MonitorSummary,
	monitorRequest,
	records,
	str,
	unconfirmedDelete,
} from "./types";

const EXA_MONITORS_URL = "https://api.exa.ai/monitors";

function headers(ctx: MonitorRequestContext): Record<string, string> {
	return { "x-api-key": ctx.apiKey };
}

function toSummary(value: unknown): MonitorSummary {
	const monitor = asRecord(value);
	const id = str(monitor?.id);
	if (!monitor || !id) throw new MonitorApiError("exa", "Exa monitor response is missing an id.");
	const urls = Array.isArray(monitor.urls) ? monitor.urls.filter(url => typeof url === "string") : [];
	return {
		provider: "exa",
		id,
		name: str(monitor.name),
		status: str(monitor.status) ?? "unknown",
		target: str(asRecord(monitor.search)?.query) ?? (urls.length ? urls.join(", ") : (str(monitor.url) ?? "")),
		schedule: str(asRecord(monitor.trigger)?.period),
		createdAt: str(monitor.createdAt),
		nextRunAt: str(monitor.nextRunAt),
	};
}

/** Text and links of a search run: the synthesized content and every result it returned. */
function searchRunFindings(output: Record<string, unknown>): Pick<MonitorEvent, "text" | "links"> {
	const links: MonitorLink[] = [];
	for (const result of records(output.results)) {
		const url = str(result.url);
		if (url) links.push({ url, title: str(result.title), note: str(result.publishedDate) });
	}
	return { text: contentText(output.content), links };
}

/** Text and links of a URL run, which returns one result per watched page: only changed and failed pages are linked. */
function urlRunFindings(output: Record<string, unknown>): Pick<MonitorEvent, "text" | "links"> {
	const links: MonitorLink[] = [];
	const changes: string[] = [];
	const results = records(output.results);
	let changed = 0;
	for (const result of results) {
		const url = str(result.url);
		if (!url) continue;
		const error = asRecord(result.error);
		if (result.hasChange === true) {
			changed++;
			links.push({ url, note: "changed" });
			const content = contentText(result.content);
			if (content) changes.push(`${url}\n${content}`);
		} else if (error) {
			links.push({ url, note: `error: ${str(error.tag) ?? "unknown"}` });
		}
	}
	const failed = links.length - changed;
	const blocks = [failed ? `${changed} changed, ${failed} error` : `${changed} changed`, ...changes];
	// The runs endpoint returns only the first pages of each run.
	if (output.hasMore === true) blocks.push(`Only the first ${results.length} pages of this run are covered.`);
	return { text: blocks.join("\n\n"), links };
}

export const exaMonitorBackend: MonitorBackend = {
	provider: "exa",

	async create(spec, ctx) {
		if (spec.urls?.length) {
			throw new MonitorApiError(
				"exa",
				"This tool only creates Exa search monitors; pass `query`, or use firecrawl to watch `urls`.",
			);
		}
		if (spec.goal) {
			throw new MonitorApiError("exa", "Exa search monitors have no `goal`; put it in `query` or use firecrawl.");
		}
		if (!spec.query) throw new MonitorApiError("exa", "Exa monitors need a `query`.");
		if (!spec.webhookUrl) {
			throw new MonitorApiError(
				"exa",
				"Exa monitors require a public HTTPS `webhook_url` (Exa rejects monitors without one). Results stay pollable with op `events`; use parallel or firecrawl for a monitor without a webhook.",
			);
		}
		const { hours } = spec.frequency;
		const body: Record<string, unknown> = {
			search: { query: spec.query },
			trigger: { type: "interval", period: hours % 24 === 0 ? `${hours / 24}d` : `${hours}h` },
			webhook: { url: spec.webhookUrl },
		};
		if (spec.name) body.name = spec.name;
		// The response also carries `webhookSecret`; it is deliberately not surfaced.
		return toSummary(await monitorRequest("exa", ctx, "POST", EXA_MONITORS_URL, headers(ctx), body));
	},

	async list(ctx, page) {
		const url = new URL(EXA_MONITORS_URL);
		url.searchParams.set("limit", String(page.limit));
		// Exa lists only search monitors unless asked for every type.
		url.searchParams.set("type", "all");
		if (page.cursor) url.searchParams.set("cursor", page.cursor);
		const payload = asRecord(await monitorRequest("exa", ctx, "GET", url.toString(), headers(ctx)));
		return { items: listRecords("exa", payload, "data").map(toSummary), nextCursor: str(payload?.nextCursor) };
	},

	async events(id, ctx, page) {
		const url = new URL(`${EXA_MONITORS_URL}/${encodeURIComponent(id)}/runs`);
		url.searchParams.set("limit", String(page.limit));
		if (page.cursor) url.searchParams.set("cursor", page.cursor);
		const payload = asRecord(await monitorRequest("exa", ctx, "GET", url.toString(), headers(ctx)));
		return {
			items: listRecords("exa", payload, "data").map(run => {
				const output = asRecord(run.output);
				const findings = output && (run.type === "url" ? urlRunFindings(output) : searchRunFindings(output));
				return {
					id: str(run.id) ?? "",
					date: str(run.completedAt) ?? str(run.failedAt) ?? str(run.startedAt) ?? str(run.createdAt),
					status: str(run.status),
					text: findings?.text ?? str(run.failReason),
					links: findings?.links ?? [],
				};
			}),
			nextCursor: str(payload?.nextCursor),
		};
	},

	async delete(id, ctx) {
		const url = `${EXA_MONITORS_URL}/${encodeURIComponent(id)}`;
		const payload = await monitorRequest("exa", ctx, "DELETE", url, headers(ctx));
		// Exa answers with the deleted monitor.
		if (asRecord(payload)?.id !== id) throw unconfirmedDelete("exa", id, payload);
	},
};
