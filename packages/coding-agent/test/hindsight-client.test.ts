import { afterEach, expect, it, vi } from "bun:test";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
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

it("sends an append retain's async flag and operation id on the body, and its update mode and entities on the item", async () => {
	const request = vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(() => Response.json({})));
	await client().retain("alpha", "acme widget notes", {
		documentId: "acme-doc-1",
		async: true,
		operationId: "11111111-1111-4111-8111-111111111111",
		updateMode: "append",
		entities: [{ text: "ACME-1", type: "issue" }],
	});
	expect(String(request.mock.calls[0]?.[0])).toBe("http://hindsight.local/v1/default/banks/alpha/memories");
	expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
		async: true,
		operation_id: "11111111-1111-4111-8111-111111111111",
		items: [
			{
				content: "acme widget notes",
				document_id: "acme-doc-1",
				update_mode: "append",
				entities: [{ text: "ACME-1", type: "issue" }],
			},
		],
	});
});

it("sends no operation id, update mode or entities on a retain that names none", async () => {
	const request = vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(() => Response.json({})));
	await client().retain("alpha", "acme widget notes", { documentId: "acme-doc-1" });
	expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
		items: [{ content: "acme widget notes", document_id: "acme-doc-1" }],
	});
});

it.each([
	["with", { source_facts: { max_tokens: -1 } }],
	["without", undefined],
] as const)("sends a recall's include option only when the caller names one (%s)", async (_case, include) => {
	const request = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(asGlobalFetch(() => Response.json({ results: [] })));
	await client().recall("alpha", "acme widget", { include });
	const body = JSON.parse(String(request.mock.calls[0]?.[1]?.body));
	expect(body.query).toBe("acme widget");
	expect(body.include).toEqual(include);
});

it.each([
	[
		"an operation",
		"getOperation",
		(api: HindsightApi) => api.getOperation("acme/alpha", "op/1"),
		"http://hindsight.local/v1/default/banks/acme%2Falpha/operations/op%2F1",
	],
	[
		"a bank's config",
		"getBankConfig",
		(api: HindsightApi) => api.getBankConfig("acme/alpha"),
		"http://hindsight.local/v1/default/banks/acme%2Falpha/config",
	],
] as const)("reads %s with a GET, each id URL-encoded", async (_case, method, read, url) => {
	const request = vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(() => Response.json({})));
	const api = client();
	expect(typeof api[method]).toBe("function");
	await read(api);
	expect(request.mock.calls.map(([input, init]) => [String(input), init?.method, init?.body])).toEqual([
		[url, "GET", undefined],
	]);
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
