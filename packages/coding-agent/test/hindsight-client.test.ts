import { afterEach, expect, it, vi } from "bun:test";
import { HindsightApi, HindsightError } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { asGlobalFetch } from "./helpers/fetch-mock";

const client = () => new HindsightApi({ baseUrl: "http://hindsight.local" });
afterEach(() => vi.restoreAllMocks());

it.each([
	["Date", new Date(2026, 5, 12, 19, 17, 0), expect.stringMatching(/^2026-06-12T19:17:00[+-]\d{2}:\d{2}$/)],
	["string", "2026-06-12T19:17:00+08:00", "2026-06-12T19:17:00+08:00"],
] as const)("writes the expected timestamp on the retain wire for a %s", async (_case, timestamp, expected) => {
	const request = vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(() => Response.json({})));
	await client().retain("omp", "evening memory", { timestamp });
	expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({ items: [{ timestamp: expected }] });
});

it.each([
	[true, 2500, [0, 1000, 2000]],
	[false, 2000, [0, 1000, 2000]],
] as const)(
	"reads every mental model and stops with or without a reported total (%s)",
	async (reportTotal, count, expectedOffsets) => {
		const offsets: number[] = [];
		const models = Array.from({ length: count }, (_, i) => ({ id: `m${i}`, bank_id: "shared", name: `Model ${i}` }));
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(input => {
				const query = new URL(String(input)).searchParams;
				const limit = Number(query.get("limit") ?? 100);
				const offset = Number(query.get("offset") ?? 0);
				offsets.push(offset);
				const items = models.slice(offset, offset + limit);
				return Response.json(reportTotal ? { items, total: count, limit, offset } : { items });
			}),
		);

		const result = await client().listMentalModels("shared", { detail: "metadata" });
		expect(result.total).toBe(count);
		expect(result.items.map(model => model.id)).toEqual(models.map(model => model.id));
		expect(offsets).toEqual([...expectedOffsets]);
	},
);

it("searches mental models over GET /mental-models/search with q, limit and repeated tag params", async () => {
	const request = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(() =>
			Response.json({
				results: [{ id: "m1", name: "Model", snippet: "No content yet.", score: 1 }],
				total: 1,
			}),
		),
	);
	const result = await client().searchMentalModels("bank/x", "deploy flow", {
		limit: 5,
		tags: ["project:a", "team"],
		tagsMatch: "any_strict",
	});
	const url = new URL(String(request.mock.calls[0]?.[0]));
	expect(request.mock.calls[0]?.[1]?.method).toBe("GET");
	expect(request.mock.calls[0]?.[1]?.body).toBeUndefined();
	expect(url.pathname).toBe("/v1/default/banks/bank%2Fx/mental-models/search");
	expect(url.searchParams.get("q")).toBe("deploy flow");
	expect(url.searchParams.get("limit")).toBe("5");
	expect(url.searchParams.getAll("tags")).toEqual(["project:a", "team"]);
	expect(url.searchParams.get("tags_match")).toBe("any_strict");
	expect(result.results[0]?.snippet).toBe("No content yet.");
});

it("omits tag params when no tags are scoped", async () => {
	const request = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(asGlobalFetch(() => Response.json({ results: [] })));
	const result = await client().searchMentalModels("b", "q", { tagsMatch: "all" });
	const url = new URL(String(request.mock.calls[0]?.[0]));
	expect(url.searchParams.has("tags")).toBe(false);
	expect(url.searchParams.has("tags_match")).toBe(false);
	expect(result).toEqual({ results: [], total: 0 });
});

it.each([
	["a model object from a pre-1.3.2 server", { id: "search", bank_id: "b", name: "Search" }],
	["a null results field", { results: null, total: 0 }],
	["a non-array results field", { results: { id: "m" } }],
	["an empty body", null],
])("rejects %s instead of reporting no matches", async (_case, body) => {
	vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(() => Response.json(body)));
	await expect(client().searchMentalModels("b", "q")).rejects.toBeInstanceOf(HindsightError);
});

it("keeps an empty results array as a valid no-match response", async () => {
	vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(() => Response.json({ results: [], total: 0 })));
	expect(await client().searchMentalModels("b", "q")).toEqual({ results: [], total: 0 });
});

it("surfaces server errors from mental model search with the status code", async () => {
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(() => Response.json({ detail: "boom" }, { status: 500 })),
	);
	const error = await client()
		.searchMentalModels("b", "q")
		.catch((e: unknown) => e);
	expect(error).toBeInstanceOf(HindsightError);
	expect((error as HindsightError).statusCode).toBe(500);
});

it("aborts an in-flight mental model search when the caller's signal fires", async () => {
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (_input, init) => {
			const hang = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => hang.reject(new Error("aborted")));
			return hang.promise;
		}),
	);
	const controller = new AbortController();
	const pending = client().searchMentalModels("b", "q", { signal: controller.signal });
	controller.abort();
	await expect(pending).rejects.toBeInstanceOf(HindsightError);
});
