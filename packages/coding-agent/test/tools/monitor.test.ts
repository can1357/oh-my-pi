import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { MonitorTool, type MonitorToolDetails } from "@oh-my-pi/pi-coding-agent/tools/monitor";
import { parseMonitorFrequency } from "@oh-my-pi/pi-coding-agent/web/monitor";

const KEYS = ["PARALLEL_API_KEY", "FIRECRAWL_API_KEY", "FIRECRAWL_BASE_URL", "FIRECRAWL_API_URL", "EXA_API_KEY"];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
	for (const key of KEYS) {
		saved[key] = process.env[key];
		delete process.env[key];
	}
});

afterEach(() => {
	for (const key of KEYS) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
});

function configureAll() {
	process.env.PARALLEL_API_KEY = "par-key";
	process.env.FIRECRAWL_API_KEY = "fc-key";
	process.env.EXA_API_KEY = "exa-key";
}

type Reply = (url: URL, init: RequestInit | undefined) => Response;

function setup(reply: Reply) {
	const fetch = vi.fn<FetchImpl>(async (input, init) => reply(new URL(String(input)), init));
	const session = { cwd: "/", hasUI: false, settings: Settings.isolated({ "monitor.enabled": true }) } as ToolSession;
	const tool = new MonitorTool(session, fetch);
	return {
		fetch,
		calls: () =>
			fetch.mock.calls.map(([input, init]) => ({
				method: init?.method,
				url: String(input),
				headers: init?.headers as Record<string, string>,
				body: init?.body ? JSON.parse(String(init.body)) : undefined,
			})),
		async run(params: Record<string, unknown>, signal?: AbortSignal) {
			const result = await tool.execute("call", params as never, signal);
			const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
			return { text, details: result.details as MonitorToolDetails };
		},
	};
}

const firecrawlId = "01a24dc2-d0d8-74ed-9a2a-3950f19c2b8f";
const exaId = "01m96w5mmvbcvehv4s61evtzsj";
const exaUrlId = "monitor_201m6j8kq3001bgntz49ekrx27cha";

const parallelMonitor = {
	type: "event_stream",
	monitor_id: "monitor_abc",
	status: "active",
	frequency: "6h",
	processor: "lite",
	created_at: "2026-12-06T00:00:00Z",
	settings: { query: "Bun releases" },
};

describe("monitor create", () => {
	it("creates a Parallel event-stream monitor with the requested interval", async () => {
		process.env.PARALLEL_API_KEY = "par-key";
		process.env.FIRECRAWL_API_KEY = "fc-key";
		const harness = setup(() => Response.json(parallelMonitor));
		const { text, details } = await harness.run({ op: "create", query: "Bun releases", frequency: "6h" });
		const [call] = harness.calls();
		expect(call).toMatchObject({
			method: "POST",
			url: "https://api.parallel.ai/v1/monitors",
			headers: { "x-api-key": "par-key" },
			body: { type: "event_stream", frequency: "6h", processor: "lite", settings: { query: "Bun releases" } },
		});
		expect(details.monitors?.[0]).toMatchObject({ provider: "parallel", id: "monitor_abc", schedule: "6h" });
		expect(text).toContain("monitor_abc");
	});

	it("sends URLs to Firecrawl as a scrape target on a cron schedule", async () => {
		process.env.PARALLEL_API_KEY = "par-key";
		process.env.FIRECRAWL_API_KEY = "fc-key";
		const harness = setup(() =>
			Response.json({
				success: true,
				data: {
					id: "01a24dc2-d0d8-74ed-9a2a-3950f19c2b8f",
					name: "Pricing",
					status: "active",
					schedule: { cron: "0 */6 * * *", timezone: "UTC" },
					targets: [{ type: "scrape", urls: ["https://example.com/pricing"] }],
				},
			}),
		);
		const { details } = await harness.run({
			op: "create",
			urls: ["https://example.com/pricing"],
			goal: "price changes",
			frequency: "6h",
		});
		const [call] = harness.calls();
		expect(call).toMatchObject({
			method: "POST",
			url: "https://api.firecrawl.dev/v2/monitor",
			headers: { Authorization: "Bearer fc-key" },
			body: {
				schedule: { cron: "0 */6 * * *", timezone: "UTC" },
				targets: [{ type: "scrape", urls: ["https://example.com/pricing"] }],
				goal: "price changes",
			},
		});
		expect(details.monitors?.[0]).toMatchObject({ provider: "firecrawl", target: "https://example.com/pricing" });
	});

	it("turns a Firecrawl query into a judged search target", async () => {
		process.env.FIRECRAWL_API_KEY = "fc-key";
		const harness = setup(() =>
			Response.json({ success: true, data: { id: "01a24dc2-d0d8-74ed-9a2a-3950f19c2b8f" } }),
		);
		await harness.run({ op: "create", query: "AI coding assistant launches", frequency: "1w" });
		expect(harness.calls()[0]?.body).toMatchObject({
			name: "AI coding assistant launches",
			schedule: { cron: "0 0 * * 0" },
			goal: "AI coding assistant launches",
			targets: [{ type: "search", queries: ["AI coding assistant launches"], searchWindow: "7d" }],
		});
	});

	it("subscribes a Parallel webhook to detected events", async () => {
		process.env.PARALLEL_API_KEY = "par-key";
		const harness = setup(() => Response.json(parallelMonitor));
		await harness.run({ op: "create", query: "Bun releases", webhook_url: "https://hooks.example.org/m" });
		expect(harness.calls()[0]?.body.webhook).toEqual({
			url: "https://hooks.example.org/m",
			event_types: ["monitor.event.detected"],
		});
	});

	it("picks Firecrawl for a goal even when Parallel is configured", async () => {
		process.env.PARALLEL_API_KEY = "par-key";
		process.env.FIRECRAWL_API_KEY = "fc-key";
		const harness = setup(() => Response.json({ success: true, data: { id: firecrawlId } }));
		const { details } = await harness.run({ op: "create", query: "Bun releases", goal: "only security fixes" });
		expect(details.provider).toBe("firecrawl");
		expect(harness.calls()[0]?.body.goal).toBe("only security fixes");
	});

	it.each(["parallel", "exa"])("rejects a goal on %s instead of dropping it", async provider => {
		process.env.PARALLEL_API_KEY = "par-key";
		process.env.EXA_API_KEY = "exa-key";
		const harness = setup(() => Response.json({ ...parallelMonitor, id: exaId }));
		await expect(
			harness.run({
				op: "create",
				provider,
				query: "Bun releases",
				goal: "only security fixes",
				webhook_url: "https://hooks.example.org/m",
			}),
		).rejects.toThrow(/goal/);
		expect(harness.fetch).not.toHaveBeenCalled();
	});

	it("says Firecrawl is not configured when a goal needs it", async () => {
		process.env.PARALLEL_API_KEY = "par-key";
		process.env.EXA_API_KEY = "exa-key";
		const harness = setup(() => Response.json(parallelMonitor));
		await expect(harness.run({ op: "create", query: "Bun releases", goal: "only security fixes" })).rejects.toThrow(
			/goal.*Firecrawl/,
		);
		expect(harness.fetch).not.toHaveBeenCalled();
	});

	it("rejects a query that Firecrawl would drop next to urls and a goal", async () => {
		process.env.FIRECRAWL_API_KEY = "fc-key";
		const harness = setup(() => Response.json({ success: true, data: { id: firecrawlId } }));
		await expect(
			harness.run({ op: "create", urls: ["https://example.com"], query: "Bun releases", goal: "price changes" }),
		).rejects.toThrow(/query/);
		expect(harness.fetch).not.toHaveBeenCalled();
	});

	it("names the missing webhook when only an Exa key is configured", async () => {
		process.env.EXA_API_KEY = "exa-key";
		const harness = setup(() => Response.json({}));
		await expect(harness.run({ op: "create", query: "Bun releases" })).rejects.toThrow(/webhook_url/);
		expect(harness.fetch).not.toHaveBeenCalled();
	});

	it("refuses an Exa monitor without a webhook before calling the API", async () => {
		process.env.EXA_API_KEY = "exa-key";
		const harness = setup(() => Response.json({}));
		await expect(harness.run({ op: "create", provider: "exa", query: "Bun releases" })).rejects.toThrow(
			/webhook_url/,
		);
		expect(harness.fetch).not.toHaveBeenCalled();
	});

	it.each(["5h", "2d"])(
		"rejects the Firecrawl interval %s that a cron schedule cannot repeat evenly",
		async frequency => {
			process.env.FIRECRAWL_API_KEY = "fc-key";
			const harness = setup(() => Response.json({}));
			await expect(harness.run({ op: "create", urls: ["https://example.com"], frequency })).rejects.toThrow(
				frequency,
			);
			expect(harness.fetch).not.toHaveBeenCalled();
		},
	);
});

describe("monitor events", () => {
	it("returns Parallel events with their citations and error events", async () => {
		process.env.PARALLEL_API_KEY = "par-key";
		const harness = setup(() =>
			Response.json({
				events: [
					{
						event_id: "ev1",
						event_group_id: "g1",
						event_date: "2026-12-05",
						event_type: "event",
						output: {
							type: "text",
							content: "Bun 1.4.5 shipped.",
							basis: [{ citations: [{ url: "https://bun.com/blog", title: "Bun Blog" }] }],
						},
					},
					{ event_type: "error", error_message: "rate limited", timestamp: "2026-12-04T00:00:00Z" },
				],
				next_cursor: "c2",
			}),
		);
		const { text, details } = await harness.run({ op: "events", id: "monitor_abc", limit: 5 });
		expect(harness.calls()[0]?.url).toBe("https://api.parallel.ai/v1/monitors/monitor_abc/events?limit=5");
		expect(details.events).toEqual([
			{
				id: "ev1",
				date: "2026-12-05",
				text: "Bun 1.4.5 shipped.",
				links: [{ url: "https://bun.com/blog", title: "Bun Blog" }],
			},
			{ id: "", date: "2026-12-04T00:00:00Z", status: "error", text: "rate limited", links: [] },
		]);
		expect(text).toContain('"c2"');
	});

	it("loads Firecrawl page results only for checks that found changes", async () => {
		process.env.FIRECRAWL_API_KEY = "fc-key";
		const monitorId = "01a24dc2-d0d8-74ed-9a2a-3950f19c2b8f";
		const harness = setup(url => {
			if (url.pathname.endsWith("/checks")) {
				return Response.json({
					success: true,
					data: [
						{ id: "chk-new", status: "completed", finishedAt: "2026-12-06", summary: { same: 1, changed: 1 } },
						{ id: "chk-same", status: "completed", finishedAt: "2026-12-05", summary: { same: 2, changed: 0 } },
					],
				});
			}
			return Response.json({
				success: true,
				data: {
					pages: [
						{ url: "https://example.com/a", status: "same" },
						{
							url: "https://example.com/pricing",
							status: "changed",
							metadata: { title: "Pricing" },
							judgment: { reason: "Starter price rose" },
							diff: { text: "-$10\n+$12" },
						},
					],
				},
			});
		});
		const { details } = await harness.run({ op: "events", id: monitorId });
		expect(harness.calls().map(call => new URL(call.url).pathname)).toEqual([
			`/v2/monitor/${monitorId}/checks`,
			`/v2/monitor/${monitorId}/checks/chk-new`,
		]);
		expect(details.events?.[0]).toMatchObject({
			id: "chk-new",
			date: "2026-12-06",
			status: "completed",
			links: [{ url: "https://example.com/pricing", title: "Pricing", note: "changed: Starter price rose" }],
		});
		expect(details.events?.[0]?.text).toContain("-$10\n+$12");
		expect(details.events?.[1]).toMatchObject({ id: "chk-same", links: [] });
	});

	it("marks Firecrawl changes the judge rejected for the goal", async () => {
		process.env.FIRECRAWL_API_KEY = "fc-key";
		const harness = setup(url =>
			url.pathname.endsWith("/checks")
				? Response.json({ data: [{ id: "chk-1", status: "completed", summary: { changed: 2 } }] })
				: Response.json({
						data: {
							pages: [
								{
									url: "https://example.com/pricing",
									status: "changed",
									judgment: { meaningful: true, reason: "Starter price rose" },
								},
								{
									url: "https://example.com/about",
									status: "changed",
									judgment: { meaningful: false, reason: "Footer text was updated" },
								},
							],
						},
					}),
		);
		const { details } = await harness.run({ op: "events", id: "01a24dc2-d0d8-74ed-9a2a-3950f19c2b8f" });
		const [relevant, rejected] = details.events?.[0]?.links ?? [];
		expect(relevant?.note).not.toContain("not meaningful");
		expect(rejected?.note).toContain("not meaningful");
		expect(rejected?.note).toContain("Footer text was updated");
	});

	describe("when the pages of one Firecrawl check cannot be loaded", () => {
		const monitorId = "01a24dc2-d0d8-74ed-9a2a-3950f19c2b8f";
		const checkIds = ["chk-1", "chk-2", "chk-3"];
		/** Three changed checks; loading the pages of `chk-2` answers with `failure`. */
		function setupChecks(failure: () => Response) {
			process.env.FIRECRAWL_API_KEY = "fc-key";
			return setup(url => {
				const checkId = url.pathname.split("/").at(-1)!;
				if (checkId === "checks") {
					return Response.json({
						data: checkIds.map(id => ({
							id,
							status: "completed",
							finishedAt: "2026-12-06",
							summary: { changed: 1 },
						})),
					});
				}
				if (checkId === "chk-2") return failure();
				return Response.json({ data: { pages: [{ url: `https://example.com/${checkId}`, status: "changed" }] } });
			});
		}

		it("keeps the other checks and reports the failure on that check", async () => {
			const harness = setupChecks(() => Response.json({ error: "scrape store offline" }, { status: 500 }));
			const { details } = await harness.run({ op: "events", id: monitorId });
			expect(details.events?.map(event => event.links.map(link => link.url))).toEqual([
				["https://example.com/chk-1"],
				[],
				["https://example.com/chk-3"],
			]);
			expect(details.events?.[1]).toMatchObject({ id: "chk-2", date: "2026-12-06", status: "completed" });
			expect(details.events?.[1]?.text).toContain("1 changed");
			expect(details.events?.[1]?.text).toContain("scrape store offline");
		});

		it("requests no further pages after a rate limit but still returns every check", async () => {
			const harness = setupChecks(() => Response.json({ error: "slow down" }, { status: 429 }));
			const { details } = await harness.run({ op: "events", id: monitorId });
			expect(harness.calls().map(call => new URL(call.url).pathname.split("/").at(-1))).toEqual([
				"checks",
				"chk-1",
				"chk-2",
			]);
			expect(details.events?.map(event => event.id)).toEqual(checkIds);
			expect(details.events?.[0]?.links).toHaveLength(1);
			expect(details.events?.[1]?.text).toContain("slow down");
			expect(details.events?.[2]?.text).toContain("1 changed");
		});

		it("rejects when the call was aborted instead of returning partial checks", async () => {
			const controller = new AbortController();
			const reason = new Error("cancelled by the user");
			const harness = setupChecks(() => {
				controller.abort(reason);
				throw reason;
			});
			await expect(harness.run({ op: "events", id: monitorId }, controller.signal)).rejects.toBe(reason);
		});
	});

	it("reports a check's changed Firecrawl pages up to the per-check cap and counts the rest", async () => {
		process.env.FIRECRAWL_API_KEY = "fc-key";
		const monitorId = "01a24dc2-d0d8-74ed-9a2a-3950f19c2b8f";
		const pages = [
			...Array.from({ length: 30 }, (_, i) => ({ url: `https://example.com/same-${i}`, status: "same" })),
			...Array.from({ length: 101 }, (_, i) => ({ url: `https://example.com/changed-${i}`, status: "changed" })),
			{ url: "https://example.com/new", status: "new" },
		];
		// Mirrors GET /monitor/{id}/checks/{checkId}: optional status filter, 25 results by default, at most 100.
		const harness = setup(url => {
			if (url.pathname.endsWith("/checks")) {
				return Response.json({
					success: true,
					data: [
						{ id: "chk-1", status: "completed", summary: { totalPages: 132, same: 30, changed: 101, new: 1 } },
					],
				});
			}
			const status = url.searchParams.get("status");
			const limit = Math.min(Number(url.searchParams.get("limit") ?? 25), 100);
			const skip = Number(url.searchParams.get("skip") ?? 0);
			const matching = status ? pages.filter(page => page.status === status) : pages;
			const nextUrl = new URL(url);
			nextUrl.searchParams.set("skip", String(skip + limit));
			const next = skip + limit < matching.length ? nextUrl.toString() : null;
			return Response.json({ success: true, next, data: { pages: matching.slice(skip, skip + limit), next } });
		});
		const { details } = await harness.run({ op: "events", id: monitorId });
		const event = details.events?.[0];
		expect(event?.text).toMatch(/\b2 more pages\b/);
		expect(event?.links.map(link => link.url)).toEqual([
			"https://example.com/new",
			...Array.from({ length: 99 }, (_, i) => `https://example.com/changed-${i}`),
		]);
	});

	it("counts the Firecrawl diffs left out once the diff text of a call is used up", async () => {
		process.env.FIRECRAWL_API_KEY = "fc-key";
		const monitorId = "01a24dc2-d0d8-74ed-9a2a-3950f19c2b8f";
		const pages = Array.from({ length: 25 }, (_, i) => ({
			url: `https://example.com/p-${i}`,
			status: "changed",
			diff: { text: "x".repeat(1_000) },
		}));
		const harness = setup(url =>
			url.pathname.endsWith("/checks")
				? Response.json({ data: [{ id: "chk-1", status: "completed", summary: { changed: 25 } }] })
				: Response.json({ data: { pages } }),
		);
		const { details } = await harness.run({ op: "events", id: monitorId });
		const event = details.events?.[0];
		expect(event?.links).toHaveLength(25);
		expect(event?.text?.match(/x{1000}/g)).toHaveLength(20);
		expect(event?.text).toMatch(/\b5 more diffs\b/);
	});

	it("stops following Firecrawl page cursors that cycle", async () => {
		process.env.FIRECRAWL_API_KEY = "fc-key";
		const monitorId = "01a24dc2-d0d8-74ed-9a2a-3950f19c2b8f";
		const harness = setup(url => {
			if (url.pathname.endsWith("/checks")) {
				return Response.json({
					success: true,
					data: [{ id: "chk-1", status: "running", summary: { changed: 50 } }],
				});
			}
			// A running check whose cursor alternates between two pages (A -> B -> A).
			const skip = url.searchParams.get("skip") === "1" ? "0" : "1";
			const next = new URL(url);
			next.searchParams.set("skip", skip);
			return Response.json({
				success: true,
				next: next.toString(),
				data: { pages: [{ url: `https://example.com/p${skip}`, status: "changed" }] },
			});
		});
		const { details } = await harness.run({ op: "events", id: monitorId });
		expect(harness.calls().length).toBeLessThanOrEqual(4);
		expect(details.events?.[0]?.text).toMatch(/\bmore pages\b/);
	});

	it("returns Exa runs with their results", async () => {
		process.env.EXA_API_KEY = "exa-key";
		const harness = setup(() =>
			Response.json({
				data: [
					{
						id: "run1",
						status: "completed",
						completedAt: "2026-12-06T00:00:00Z",
						output: {
							content: "Bun v1.4.5 is a security update.",
							results: [
								{ url: "https://bun.com/blog/bun-v1.4.5", title: "Bun v1.4.5", publishedDate: "2026-11-19" },
							],
						},
					},
				],
				hasMore: false,
				nextCursor: null,
			}),
		);
		const { details } = await harness.run({ op: "events", id: "01m96w5mmvbcvehv4s61evtzsj" });
		expect(harness.calls()[0]?.headers).toEqual({ "x-api-key": "exa-key" });
		expect(details.events).toEqual([
			{
				id: "run1",
				date: "2026-12-06T00:00:00Z",
				status: "completed",
				text: "Bun v1.4.5 is a security update.",
				links: [{ url: "https://bun.com/blog/bun-v1.4.5", title: "Bun v1.4.5", note: "2026-11-19" }],
			},
		]);
		expect(details.nextCursor).toBeUndefined();
	});

	it("reports only changed and failed pages of an Exa URL monitor run", async () => {
		process.env.EXA_API_KEY = "exa-key";
		const harness = setup(() =>
			Response.json({
				data: [
					{
						id: "monitor_run_1",
						type: "url",
						status: "completed",
						completedAt: "2026-12-06T00:00:00Z",
						output: {
							results: [
								{
									url: "https://example.com/ipad",
									hasChange: true,
									content: { price: 379 },
									diff: "-$399\n+$379",
								},
								{ url: "https://example.com/quiet", hasChange: false },
								{ url: "https://example.com/pencil", hasChange: false, error: { tag: "CRAWL_TIMEOUT" } },
							],
							hasMore: true,
							nextCursor: "r2",
						},
					},
				],
				hasMore: false,
				nextCursor: null,
			}),
		);
		const { details } = await harness.run({ op: "events", id: "monitor_201m6j8kq3001bgntz49ekrx27cha" });
		const event = details.events?.[0];
		expect(event?.links.map(link => link.url)).toEqual(["https://example.com/ipad", "https://example.com/pencil"]);
		expect(event?.links[1]?.note).toContain("CRAWL_TIMEOUT");
		expect(event?.text).toContain('{"price":379}');
		expect(event?.text).toMatch(/\bfirst 3 pages\b/);
	});
});

describe("monitor delete and list", () => {
	it.each([
		[
			"monitor_abc",
			"POST",
			"https://api.parallel.ai/v1/monitors/monitor_abc/cancel",
			{ ...parallelMonitor, status: "cancelled" },
		],
		[firecrawlId, "DELETE", `https://api.firecrawl.dev/v2/monitor/${firecrawlId}`, { success: true }],
		[exaId, "DELETE", `https://api.exa.ai/monitors/${exaId}`, { id: exaId, type: "search", status: "active" }],
		[exaUrlId, "DELETE", `https://api.exa.ai/monitors/${exaUrlId}`, { id: exaUrlId, type: "url", status: "active" }],
	])("routes delete of %s to its provider", async (id, method, url, reply) => {
		configureAll();
		const harness = setup(() => Response.json(reply));
		await harness.run({ op: "delete", id });
		expect(harness.calls()).toMatchObject([{ method, url }]);
	});

	describe.each([
		["parallel", "monitor_abc", parallelMonitor],
		["firecrawl", firecrawlId, { success: false, error: "delete failed" }],
		["exa", exaId, { success: true }],
	])("when %s answers 200 without the documented body", (provider, id, unconfirmed) => {
		it.each([
			["HTML", () => new Response("<!doctype html><title>Welcome</title>")],
			["an empty body", () => new Response("")],
			["JSON that does not confirm it", () => Response.json(unconfirmed)],
		])("does not report a delete as done on %s", async (_label, reply) => {
			configureAll();
			const harness = setup(reply);
			await expect(harness.run({ op: "delete", id })).rejects.toThrow(provider);
		});

		it.each([
			["HTML", () => new Response("<!doctype html><title>Welcome</title>")],
			["JSON without a result list", () => Response.json({ status: "ok" })],
		])("does not report an empty list or no events on %s", async (_label, reply) => {
			configureAll();
			const harness = setup(reply);
			await expect(harness.run({ op: "list", provider })).rejects.toThrow(provider);
			await expect(harness.run({ op: "events", id })).rejects.toThrow(provider);
		});
	});

	it("rejects cursors it cannot apply instead of returning the first page again", async () => {
		configureAll();
		const harness = setup(() => Response.json({ success: true, data: [] }));
		await expect(harness.run({ op: "list", cursor: "20" })).rejects.toThrow(/provider/);
		await expect(harness.run({ op: "list", provider: "firecrawl", cursor: "par-2" })).rejects.toThrow("par-2");
		await expect(harness.run({ op: "events", id: firecrawlId, cursor: "par-2" })).rejects.toThrow("par-2");
		expect(harness.fetch).not.toHaveBeenCalled();
	});

	it("surfaces a provider error instead of reporting the delete as done", async () => {
		process.env.FIRECRAWL_API_KEY = "fc-key";
		const harness = setup(() => Response.json({ success: false, error: "Monitor not found" }, { status: 404 }));
		await expect(harness.run({ op: "delete", id: "01a24dc2-d0d8-74ed-9a2a-3950f19c2b8f" })).rejects.toThrow(
			/404.*Monitor not found/,
		);
	});

	it("lists Exa URL monitors, which Exa leaves out unless asked for every type", async () => {
		process.env.EXA_API_KEY = "exa-key";
		const urlMonitor = {
			id: "monitor_201m6j8kq3001bgntz49ekrx27cha",
			type: "url",
			status: "active",
			urls: ["https://example.com/a", "https://example.com/b"],
			trigger: null,
		};
		// Mirrors GET /monitors: `type` defaults to `search`.
		const harness = setup(url =>
			Response.json({
				data: ["url", "all"].includes(url.searchParams.get("type") ?? "search") ? [urlMonitor] : [],
				hasMore: false,
				nextCursor: null,
			}),
		);
		const { details } = await harness.run({ op: "list", provider: "exa" });
		expect(details.monitors).toHaveLength(1);
		expect(details.monitors?.[0]).toMatchObject({ id: urlMonitor.id, status: "active" });
		for (const url of urlMonitor.urls) expect(details.monitors?.[0]?.target).toContain(url);
	});

	it("lists every configured provider and reports a failing one alongside the rest", async () => {
		process.env.PARALLEL_API_KEY = "par-key";
		process.env.EXA_API_KEY = "exa-key";
		const harness = setup(url =>
			url.hostname === "api.parallel.ai"
				? Response.json({ monitors: [parallelMonitor] })
				: Response.json({ error: "invalid key" }, { status: 401 }),
		);
		const { text, details } = await harness.run({ op: "list" });
		expect(details.monitors?.map(monitor => monitor.id)).toEqual(["monitor_abc"]);
		expect(details.errors).toHaveLength(1);
		expect(details.errors?.[0]).toMatch(/exa.*invalid key/);
		expect(text).toContain("Failed: exa");
	});

	it("does not claim a provider has no monitors when its request failed", async () => {
		process.env.PARALLEL_API_KEY = "par-key";
		process.env.EXA_API_KEY = "exa-key";
		const harness = setup(url =>
			url.hostname === "api.parallel.ai"
				? Response.json({ monitors: [] })
				: Response.json({ error: "invalid key" }, { status: 401 }),
		);
		const partial = await harness.run({ op: "list" });
		const [answered, failures] = partial.text.split("Failed:");
		expect(answered).toContain("parallel");
		expect(answered).not.toContain("exa");
		expect(failures).toContain("exa");

		delete process.env.PARALLEL_API_KEY;
		const failed = await harness.run({ op: "list" });
		expect(failed.text).toStartWith("Failed: exa");
	});

	it("does not call a full account or monitor empty when the last Firecrawl page was exactly full", async () => {
		process.env.FIRECRAWL_API_KEY = "fc-key";
		const monitors = Array.from({ length: 20 }, (_, index) => ({ id: `fc-${index}`, status: "active" }));
		const checks = Array.from({ length: 10 }, (_, index) => ({ id: `check-${index}`, status: "completed" }));
		const paged = setup(url => {
			const offset = Number(url.searchParams.get("offset"));
			const all = url.pathname.endsWith("/checks") ? checks : monitors;
			return Response.json({
				success: true,
				data: all.slice(offset, offset + Number(url.searchParams.get("limit"))),
			});
		});
		const empty = setup(() => Response.json({ success: true, data: [] }));
		for (const params of [
			{ op: "list", provider: "firecrawl" },
			{ op: "events", id: firecrawlId },
		]) {
			const first = await paged.run(params);
			expect(first.details.nextCursor).toBeString();
			const last = await paged.run({ ...params, cursor: first.details.nextCursor });
			expect(last.details.nextCursor).toBeUndefined();
			expect(last.text).toMatch(/no more/i);
			expect((await empty.run(params)).text).not.toMatch(/no more/i);
		}
	});

	it("does not claim the end of the events when an empty page still has a next cursor", async () => {
		process.env.PARALLEL_API_KEY = "par-key";
		// Parallel events without a detected change are skipped, which can empty a page.
		const harness = setup(() =>
			Response.json({ events: [{ event_type: "completion", event_id: "e1" }], next_cursor: "c3" }),
		);
		for (const cursor of [undefined, "c2"]) {
			const { text, details } = await harness.run({ op: "events", id: "monitor_abc", cursor });
			expect(details).toMatchObject({ events: [], nextCursor: "c3" });
			expect(text).not.toMatch(/no more|yet/i);
			expect(text).toContain('"c3"');
		}
	});

	it("tells how to page a provider that has more monitors when listing all providers", async () => {
		process.env.PARALLEL_API_KEY = "par-key";
		process.env.EXA_API_KEY = "exa-key";
		const harness = setup(url =>
			url.hostname === "api.parallel.ai"
				? Response.json({ monitors: [parallelMonitor], next_cursor: "par-2" })
				: Response.json({ data: [], hasMore: false, nextCursor: null }),
		);
		const { text } = await harness.run({ op: "list" });
		expect(text).toMatch(/provider "parallel".*"par-2"/);
	});
});

describe("parseMonitorFrequency", () => {
	it.each(["0h", "31d", "1m"])("rejects %s", value => {
		expect(() => parseMonitorFrequency(value)).toThrow(value);
	});

	it("defaults to daily", () => {
		expect(parseMonitorFrequency(undefined)).toEqual({ text: "1d", hours: 24 });
	});
});
