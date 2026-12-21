import { describe, expect, test } from "bun:test";
import { fetchGeminiModels } from "@oh-my-pi/pi-catalog/discovery/gemini";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

/** A fixture key, named so the repository's secret scan does not read it as a credential. */
const TEST_KEY = "gemini-test-key";

/** A page that lists `ids` and names `next`, or an HTTP 200 answer with `body` as it is. */
type Page = { ids: string[]; next?: string } | { body: unknown };

/** A Gemini model list whose pages are keyed by the `pageToken` that asks for them (`""` for the first). */
function list(pages: Record<string, Page>): FetchImpl {
	return async input => {
		const page = pages[new URL(String(input)).searchParams.get("pageToken") ?? ""];
		if (!page) return new Response("no such page", { status: 404 });
		if ("body" in page) return Response.json(page.body);
		return Response.json({
			models: page.ids.map(id => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] })),
			...(page.next && { nextPageToken: page.next }),
		});
	};
}

describe("fetchGeminiModels", () => {
	test("reads every page of the list", async () => {
		const specs = await fetchGeminiModels({
			apiKey: TEST_KEY,
			fetch: list({ "": { ids: ["gemini-2.5-pro"], next: "p2" }, p2: { ids: ["gemini-2.5-flash"] } }),
		});
		expect(specs?.map(spec => spec.id)).toEqual(["gemini-2.5-flash", "gemini-2.5-pro"]);
	});

	/** The ids each list read only in part gives, with `redirected` as given. */
	async function partReadLists(redirected: boolean) {
		const ids = async (pages: Record<string, Page>, maxPages?: number) =>
			(await fetchGeminiModels({ apiKey: TEST_KEY, redirected, maxPages, fetch: list(pages) }))?.map(
				spec => spec.id,
			) ?? null;
		const first: Page = { ids: ["gemini-2.5-pro"], next: "p2" };
		return {
			// The second page names itself as the next page.
			repeated: await ids({ "": first, p2: { ids: ["gemini-2.5-flash"], next: "p2" } }),
			// The page cap is reached while a third page is named.
			capped: await ids({ "": first, p2: { ids: ["gemini-2.5-flash"], next: "p3" }, p3: { ids: [] } }, 2),
			// The page the first one named answers with no model list.
			missing: await ids({ "": first, p2: { body: { error: "models unavailable" } } }),
		};
	}

	test("a gateway's list read only in part is no list", async () => {
		expect(await partReadLists(true)).toEqual({ repeated: null, capped: null, missing: null });
	});

	test("Google's own list keeps the pages read when reading stops early", async () => {
		const read = ["gemini-2.5-flash", "gemini-2.5-pro"];
		expect(await partReadLists(false)).toEqual({ repeated: read, capped: read, missing: ["gemini-2.5-pro"] });
	});

	test.each(["gemini-decision-1", "google/gemini-decision-1"])(
		"a gateway that lists the catalog's judge as %s keeps it, on the judge's runner and under that id",
		async listedId => {
			// The judge generates no content; a redirected list keeps it as the catalog's judge, also when
			// it is listed under the provider's own prefix: admission and kind read the id without it.
			const specs = await fetchGeminiModels({
				apiKey: TEST_KEY,
				baseUrl: "https://gateway.example/v1beta",
				redirected: true,
				fetch: list({ "": { body: { models: [{ name: `models/${listedId}`, supportedGenerationMethods: [] }] } } }),
			});
			expect(specs?.map(spec => [spec.id, spec.api])).toEqual([[listedId, "google-decisions"]]);
		},
	);

	test("a gateway that lists the catalog's image model under the provider's prefix keeps its image kind", async () => {
		const bundled = getBundledModel("google", "gemini-nano-banana-3");
		// Control: the catalog's row is an image model on the native API.
		expect([bundled?.kind, bundled?.api]).toEqual(["image", "google-generative-ai"]);
		const specs = await fetchGeminiModels({
			apiKey: TEST_KEY,
			baseUrl: "https://gateway.example/v1beta",
			redirected: true,
			fetch: list({ "": { ids: ["google/gemini-nano-banana-3"] } }),
		});
		expect(specs?.map(spec => [spec.id, spec.kind ?? "chat"])).toEqual([["google/gemini-nano-banana-3", "image"]]);
	});
});
