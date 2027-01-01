import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import monitorDescription from "../prompts/tools/monitor.md" with { type: "text" };
import {
	inferMonitorProvider,
	MONITOR_BACKENDS,
	MONITOR_PROVIDERS,
	type MonitorEvent,
	type MonitorFrequency,
	type MonitorProvider,
	type MonitorSummary,
	parseMonitorFrequency,
	resolveMonitorKeys,
} from "../web/monitor";
import type { ToolSession } from ".";
import { ToolError, throwIfAborted } from "./tool-errors";

export const monitorSchema = type({
	op: type("'create' | 'list' | 'events' | 'delete'").describe("monitor operation"),
	"provider?": type("'parallel' | 'firecrawl' | 'exa'").describe(
		"backend; create defaults to the first configured, events/delete infer it from the id",
	),
	"id?": type("string").describe("monitor id (events, delete)"),
	"query?": type("string").describe("create: what to watch the web for"),
	"urls?": type("string[]").describe("create: pages to diff on each check (firecrawl)"),
	"goal?": type("string").describe("create: what counts as a meaningful change (firecrawl)"),
	"name?": type("string").describe("create: display name"),
	"frequency?": type("string").describe("create: check interval <n>h|d|w, 1h-30d (default 1d)"),
	"webhook_url?": type("string").describe("create: optional public HTTPS push target (required by exa)"),
	"limit?": type("number").describe("max items (list default 20, events default 10, max 50)"),
	"cursor?": type("string").describe("next-page token from a previous list/events result (list: with provider)"),
});

export type MonitorToolInput = typeof monitorSchema.infer;

export interface MonitorToolDetails {
	op: MonitorToolInput["op"];
	provider?: MonitorProvider;
	monitors?: MonitorSummary[];
	events?: MonitorEvent[];
	nextCursor?: string;
	/** Per-provider failures from a multi-provider `list`. */
	errors?: string[];
}

const MAX_LIMIT = 50;

function pageLimit(limit: number | undefined, fallback: number): number {
	if (limit === undefined) return fallback;
	return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit)));
}

function formatMonitor(monitor: MonitorSummary): string {
	const head = `- ${monitor.provider} ${monitor.id} [${monitor.status}]${monitor.name ? ` ${monitor.name}` : ""}`;
	const meta = [
		monitor.target && `watches: ${monitor.target}`,
		monitor.schedule && `schedule: ${monitor.schedule}`,
		monitor.lastRunAt && `last run: ${monitor.lastRunAt}`,
		monitor.nextRunAt && `next run: ${monitor.nextRunAt}`,
	].filter(Boolean);
	return meta.length ? `${head}\n  ${meta.join("; ")}` : head;
}

function formatEvent(event: MonitorEvent): string {
	const lines = [`## ${event.date ?? "undated"}${event.status ? ` [${event.status}]` : ""} ${event.id}`];
	if (event.text) lines.push(event.text);
	for (const link of event.links) {
		lines.push(`- ${link.title ? `${link.title} ` : ""}${link.url}${link.note ? ` (${link.note})` : ""}`);
	}
	return lines.join("\n");
}

function withCursor(text: string, cursor: string | undefined): string {
	return cursor ? `${text}\n\nMore results: pass cursor "${cursor}".` : text;
}

/** Only an empty first page with no next page means there is nothing at all. */
function emptyPage(subject: string, none: string, cursor: string | undefined, hasMore: boolean): string {
	if (hasMore) return `This page has no ${subject}.`;
	return cursor ? `No more ${subject}.` : none;
}

/** Recurring web watches on Parallel Monitor, Firecrawl monitoring and Exa Monitors; results are polled, not pushed. */
export class MonitorTool implements AgentTool<typeof monitorSchema, MonitorToolDetails> {
	readonly name = "monitor";
	readonly approval = (args: unknown): ToolApprovalDecision => {
		const op = args && typeof args === "object" && "op" in args ? args.op : undefined;
		return op === "list" || op === "events" ? "read" : "exec";
	};
	readonly label = "Monitor";
	readonly summary = "Create, list, poll and delete recurring web monitors";
	readonly loadMode = "discoverable";
	readonly description = prompt.render(monitorDescription);
	readonly parameters = monitorSchema;
	readonly strict = false;

	readonly #session: ToolSession;
	readonly #fetch: FetchImpl;

	constructor(session: ToolSession, fetchImpl: FetchImpl = fetch) {
		this.#session = session;
		this.#fetch = fetchImpl;
	}

	async execute(
		_toolCallId: string,
		params: MonitorToolInput,
		signal?: AbortSignal,
	): Promise<AgentToolResult<MonitorToolDetails>> {
		const keys = await resolveMonitorKeys(this.#session.settings.getStorage());
		throwIfAborted(signal);
		const context = (provider: MonitorProvider) => {
			const apiKey = keys[provider];
			if (!apiKey) throw new ToolError(`No ${provider} API key is configured for monitors.`);
			return { apiKey, fetch: this.#fetch, signal };
		};
		const configured = MONITOR_PROVIDERS.filter(provider => keys[provider]);
		if (!configured.length) {
			throw new ToolError(
				"No monitor provider is configured: set PARALLEL_API_KEY, FIRECRAWL_API_KEY or EXA_API_KEY.",
			);
		}

		switch (params.op) {
			case "create": {
				const goal = params.goal?.trim() || undefined;
				const needsFirecrawl = Boolean(params.urls?.length || goal);
				const candidates: MonitorProvider[] = params.provider
					? [params.provider]
					: needsFirecrawl
						? ["firecrawl"]
						: ["parallel", "firecrawl", ...(params.webhook_url ? (["exa"] as const) : [])];
				const provider = candidates.find(candidate => keys[candidate]);
				if (!provider) {
					if (needsFirecrawl && !params.provider) {
						throw new ToolError("`urls` and `goal` need Firecrawl, and no Firecrawl API key is configured.");
					}
					throw new ToolError(
						keys.exa && !params.provider
							? "Only an Exa key is configured, and Exa monitors require a public HTTPS `webhook_url`."
							: `No API key is configured for ${candidates.join(" or ")} monitors.`,
					);
				}
				let frequency: MonitorFrequency;
				try {
					frequency = parseMonitorFrequency(params.frequency);
				} catch (err) {
					throw new ToolError(err instanceof Error ? err.message : String(err));
				}
				const monitor = await MONITOR_BACKENDS[provider].create(
					{
						query: params.query?.trim() || undefined,
						urls: params.urls,
						goal,
						name: params.name?.trim() || undefined,
						frequency,
						webhookUrl: params.webhook_url?.trim() || undefined,
					},
					context(provider),
				);
				return {
					content: [
						{
							type: "text",
							text: `Created ${provider} monitor. It bills on every run until deleted.\n${formatMonitor(monitor)}`,
						},
					],
					details: { op: "create", provider, monitors: [monitor] },
				};
			}
			case "list": {
				if (params.cursor && !params.provider) {
					throw new ToolError("op list needs `provider` with `cursor`: each provider has its own pages.");
				}
				const limit = pageLimit(params.limit, 20);
				const providers = params.provider ? [params.provider] : configured;
				const results = await Promise.allSettled(
					providers.map(provider =>
						MONITOR_BACKENDS[provider].list(context(provider), {
							limit,
							cursor: params.cursor,
						}),
					),
				);
				const monitors: MonitorSummary[] = [];
				const answered: MonitorProvider[] = [];
				const errors: string[] = [];
				let nextCursor: string | undefined;
				const more: string[] = [];
				results.forEach((result, index) => {
					const provider = providers[index]!;
					if (result.status === "fulfilled") {
						answered.push(provider);
						monitors.push(...result.value.items);
						if (params.provider) nextCursor = result.value.nextCursor;
						else if (result.value.nextCursor) {
							more.push(
								`${provider} has more: pass provider "${provider}" and cursor "${result.value.nextCursor}".`,
							);
						}
					} else {
						const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
						errors.push(`${provider}: ${reason}`);
					}
				});
				if (params.provider && errors.length) throw new ToolError(errors[0]!);
				const blocks = monitors.length ? [monitors.map(formatMonitor).join("\n")] : [];
				if (!monitors.length && answered.length) {
					const subject = `monitors on ${answered.join(", ")}`;
					blocks.push(emptyPage(subject, `No ${subject}.`, params.cursor, Boolean(nextCursor || more.length)));
				}
				blocks.push(...more);
				if (errors.length) blocks.push(`Failed: ${errors.join("; ")}`);
				const text = blocks.join("\n\n");
				return {
					content: [{ type: "text", text: withCursor(text, nextCursor) }],
					details: { op: "list", provider: params.provider, monitors, nextCursor, errors },
				};
			}
			case "events":
			case "delete": {
				const id = params.id?.trim();
				if (!id) throw new ToolError(`op ${params.op} needs the monitor \`id\`.`);
				const provider = params.provider ?? inferMonitorProvider(id);
				if (!provider) throw new ToolError(`Cannot tell which provider owns monitor ${id}; pass \`provider\`.`);
				if (params.op === "delete") {
					await MONITOR_BACKENDS[provider].delete(id, context(provider));
					return {
						content: [{ type: "text", text: `Deleted ${provider} monitor ${id}; it will not run again.` }],
						details: { op: "delete", provider },
					};
				}
				const page = await MONITOR_BACKENDS[provider].events(id, context(provider), {
					limit: pageLimit(params.limit, 10),
					cursor: params.cursor,
				});
				const owner = `${provider} monitor ${id}`;
				const text = page.items.length
					? page.items.map(formatEvent).join("\n\n")
					: emptyPage(
							`events for ${owner}`,
							`No events yet for ${owner}.`,
							params.cursor,
							Boolean(page.nextCursor),
						);
				return {
					content: [{ type: "text", text: withCursor(text, page.nextCursor) }],
					details: { op: "events", provider, events: page.items, nextCursor: page.nextCursor },
				};
			}
		}
	}
}
