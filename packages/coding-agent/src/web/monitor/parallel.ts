/**
 * Parallel Monitor API (GA `/v1/monitors`): event-stream monitors over a
 * natural-language query. Each execution reports only net-new events.
 */
import { asRecord } from "@oh-my-pi/pi-utils";
import {
	contentText,
	listRecords,
	type MonitorBackend,
	type MonitorEvent,
	type MonitorLink,
	MonitorApiError,
	type MonitorRequestContext,
	type MonitorSummary,
	monitorRequest,
	records,
	str,
	unconfirmedDelete,
} from "./types";

const PARALLEL_MONITORS_URL = "https://api.parallel.ai/v1/monitors";

function headers(ctx: MonitorRequestContext): Record<string, string> {
	return { "x-api-key": ctx.apiKey };
}

function toSummary(value: unknown): MonitorSummary {
	const monitor = asRecord(value);
	const id = str(monitor?.monitor_id);
	if (!monitor || !id) throw new MonitorApiError("parallel", "Parallel monitor response is missing monitor_id.");
	const settings = asRecord(monitor.settings);
	return {
		provider: "parallel",
		id,
		status: str(monitor.status) ?? "unknown",
		target: str(settings?.query) ?? str(settings?.task_run_id) ?? "",
		schedule: str(monitor.frequency),
		createdAt: str(monitor.created_at),
		lastRunAt: str(monitor.last_run_at),
	};
}

function toEvent(value: Record<string, unknown>): MonitorEvent | undefined {
	const id = str(value.event_id) ?? str(value.event_group_id) ?? "";
	if (str(value.event_type) === "error") {
		return { id, date: str(value.timestamp), status: "error", text: str(value.error_message), links: [] };
	}
	const output = asRecord(value.output) ?? asRecord(value.changed_output);
	if (!output) return undefined;
	const links: MonitorLink[] = [];
	const seen = new Set<string>();
	for (const basis of records(output.basis)) {
		for (const citation of records(basis.citations)) {
			const url = str(citation.url);
			if (!url || seen.has(url)) continue;
			seen.add(url);
			links.push({ url, title: str(citation.title) });
		}
	}
	return { id, date: str(value.event_date), text: contentText(output.content), links };
}

export const parallelMonitorBackend: MonitorBackend = {
	provider: "parallel",

	async create(spec, ctx) {
		if (spec.urls?.length) {
			throw new MonitorApiError(
				"parallel",
				"Parallel monitors watch a query, not URLs; pass `query` or use firecrawl.",
			);
		}
		if (spec.goal) {
			throw new MonitorApiError("parallel", "Parallel monitors have no `goal`; put it in `query` or use firecrawl.");
		}
		if (!spec.query) throw new MonitorApiError("parallel", "Parallel monitors need a `query`.");
		const body: Record<string, unknown> = {
			type: "event_stream",
			frequency: spec.frequency.text,
			processor: "lite",
			settings: { query: spec.query },
		};
		if (spec.webhookUrl) body.webhook = { url: spec.webhookUrl, event_types: ["monitor.event.detected"] };
		if (spec.name) body.metadata = { name: spec.name.slice(0, 512) };
		const monitor = toSummary(
			await monitorRequest("parallel", ctx, "POST", PARALLEL_MONITORS_URL, headers(ctx), body),
		);
		return spec.name ? { ...monitor, name: spec.name } : monitor;
	},

	async list(ctx, page) {
		const url = new URL(PARALLEL_MONITORS_URL);
		url.searchParams.set("limit", String(page.limit));
		if (page.cursor) url.searchParams.set("cursor", page.cursor);
		const payload = asRecord(await monitorRequest("parallel", ctx, "GET", url.toString(), headers(ctx)));
		return {
			items: listRecords("parallel", payload, "monitors").map(monitor => {
				const summary = toSummary(monitor);
				const name = str(asRecord(monitor.metadata)?.name);
				return name ? { ...summary, name } : summary;
			}),
			nextCursor: str(payload?.next_cursor),
		};
	},

	async events(id, ctx, page) {
		const url = new URL(`${PARALLEL_MONITORS_URL}/${encodeURIComponent(id)}/events`);
		url.searchParams.set("limit", String(page.limit));
		if (page.cursor) url.searchParams.set("cursor", page.cursor);
		const payload = asRecord(await monitorRequest("parallel", ctx, "GET", url.toString(), headers(ctx)));
		const items: MonitorEvent[] = [];
		for (const event of listRecords("parallel", payload, "events")) {
			const normalized = toEvent(event);
			if (normalized) items.push(normalized);
		}
		return { items, nextCursor: str(payload?.next_cursor) };
	},

	async delete(id, ctx) {
		// Parallel has no delete; cancelling is permanent, stops all further runs and returns the cancelled monitor.
		const payload = await monitorRequest(
			"parallel",
			ctx,
			"POST",
			`${PARALLEL_MONITORS_URL}/${encodeURIComponent(id)}/cancel`,
			headers(ctx),
		);
		const monitor = asRecord(payload);
		if (monitor?.monitor_id !== id || monitor.status !== "cancelled") {
			throw unconfirmedDelete("parallel", id, payload);
		}
	},
};
