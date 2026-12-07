import { afterEach, describe, expect, it, vi } from "bun:test";
import { HindsightApi } from "../../src/hindsight/client";

type FetchInput = string | URL | Request;
type FetchInit = RequestInit | BunFetchRequestInit;

const stubFetch = (impl: (input: FetchInput, init?: FetchInit) => Promise<Response>) =>
	vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(impl, { preconnect: globalThis.fetch.preconnect }));

describe("HindsightApi", () => {
	afterEach(() => vi.restoreAllMocks());

	it("combines caller cancellation with the request timeout", async () => {
		let requestSignal: AbortSignal | undefined;
		stubFetch(async (_input, init) => {
			requestSignal = init?.signal ?? undefined;
			return Response.json({ results: [] });
		});
		const caller = new AbortController();
		await new HindsightApi({ baseUrl: "https://hindsight.example" }).recall("bank", "query", {
			signal: caller.signal,
		});
		expect(requestSignal).not.toBe(caller.signal);
		caller.abort(new Error("caller aborted"));
		expect(requestSignal?.aborted).toBe(true);
		expect(requestSignal?.reason).toBe(caller.signal.reason);
	});

	it("reports the effective per-op deadline, falling back to the request default", async () => {
		stubFetch(async () => {
			throw new DOMException("The operation timed out.", "TimeoutError");
		});
		const client = new HindsightApi({
			baseUrl: "https://hindsight.example",
			timeouts: { reflect: 90_000, recall: 15_000, request: 45_000 },
		});
		await expect(client.reflect("bank", "q")).rejects.toThrow("reflect request timed out after 90s");
		await expect(client.recall("bank", "q")).rejects.toThrow("recall request timed out after 15s");
		await expect(client.createBank("bank")).rejects.toThrow("createBank request timed out after 45s");
	});
});
