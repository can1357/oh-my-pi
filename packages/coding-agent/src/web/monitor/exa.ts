/**
 * Exa Monitors API (`/monitors`): a scheduled Exa search that keeps only
 * results earlier runs did not return. Exa requires a webhook receiver on
 * every monitor; run output stays readable through the runs endpoint.
 */
import { asRecord } from "@oh-my-pi/pi-utils";
import {
	contentText,
	type MonitorBackend,
	MonitorApiError,
	type MonitorRequestContext,
	type MonitorSummary,
	monitorRequest,
	records,
	str,
} from "./types";

const EXA_MONITORS_URL = "https://api.exa.ai/monitors";

function headers(ctx: MonitorRequestContext): Record<string, string> {
	return { "x-api-key": ctx.apiKey };
}

function toSummary(value: unknown): MonitorSummary {
	const monitor = asRecord(value);
	const id = str(monitor?.id);
	if (!monitor || !id) throw new MonitorApiError("exa", "Exa monitor response is missing an id.");
	return {
		provider: "exa",
		id,
		name: str(monitor.name),
		status: str(monitor.status) ?? "unknown",
		target: str(asRecord(monitor.search)?.query) ?? "",
		schedule: str(asRecord(monitor.trigger)?.period),
		createdAt: str(monitor.createdAt),
		nextRunAt: str(monitor.nextRunAt),
	};
}

export const exaMonitorBackend: MonitorBackend = {
	provider: "exa",

	async create(spec, ctx) {
		if (spec.urls?.length) {
			throw new MonitorApiError("exa", "Exa monitors watch a query, not URLs; pass `query` or use firecrawl.");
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
		if (page.cursor) url.searchParams.set("cursor", page.cursor);
		const payload = asRecord(await monitorRequest("exa", ctx, "GET", url.toString(), headers(ctx)));
		return { items: records(payload?.data).map(toSummary), nextCursor: str(payload?.nextCursor) };
	},

	async events(id, ctx, page) {
		const url = new URL(`${EXA_MONITORS_URL}/${encodeURIComponent(id)}/runs`);
		url.searchParams.set("limit", String(page.limit));
		if (page.cursor) url.searchParams.set("cursor", page.cursor);
		const payload = asRecord(await monitorRequest("exa", ctx, "GET", url.toString(), headers(ctx)));
		return {
			items: records(payload?.data).map(run => {
				const output = asRecord(run.output);
				return {
					id: str(run.id) ?? "",
					date: str(run.completedAt) ?? str(run.failedAt) ?? str(run.startedAt) ?? str(run.createdAt),
					status: str(run.status),
					text: contentText(output?.content) ?? str(run.failReason),
					links: records(output?.results).flatMap(result => {
						const resultUrl = str(result.url);
						return resultUrl
							? [{ url: resultUrl, title: str(result.title), note: str(result.publishedDate) }]
							: [];
					}),
				};
			}),
			nextCursor: str(payload?.nextCursor),
		};
	},

	async delete(id, ctx) {
		await monitorRequest("exa", ctx, "DELETE", `${EXA_MONITORS_URL}/${encodeURIComponent(id)}`, headers(ctx));
	},
};
