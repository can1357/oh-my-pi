import { describe, expect, it } from "bun:test";
import { ProviderHttpError } from "../src/error/classes";
import { classify, Flag, is } from "../src/error/flags";
import { getProviderDefinition } from "../src/registry/registry";
import type { FetchImpl } from "../src/types";
import { mockFetch } from "./helpers/fetch-mock";

const loginOpenKodo = getProviderDefinition("openkodo")?.login;
if (!loginOpenKodo) throw new Error("OpenKodo login is not registered");

const MODELS_URL = "https://api.openkodo.ai/v1/models";
const API_KEY = "ok_live_test";

async function captureError(run: () => Promise<unknown>): Promise<Error> {
	try {
		await run();
	} catch (error) {
		if (error instanceof Error) return error;
		throw new Error("login rejected with a non-Error value");
	}
	throw new Error("login unexpectedly succeeded");
}

function recordingFetch(respond: () => Response): {
	fetch: FetchImpl;
	requests: { url: string; method: string; authorization: string | null }[];
} {
	const requests: { url: string; method: string; authorization: string | null }[] = [];
	const fetchMock = mockFetch((input, init) => {
		const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
		requests.push({
			url: request.url,
			method: request.method,
			authorization: request.headers.get("authorization"),
		});
		return respond();
	});
	return { fetch: fetchMock, requests };
}

describe("OpenKodo login", () => {
	it("rejects an invalid key from the models endpoint as an auth failure", async () => {
		const { fetch, requests } = recordingFetch(() =>
			Response.json(
				{
					error: {
						code: "invalid_api_key",
						message: "Invalid or revoked API key.",
						type: "authentication_error",
					},
				},
				{ status: 401 },
			),
		);

		const error = await captureError(() => loginOpenKodo({ onPrompt: async () => API_KEY, fetch }));

		expect(error).toBeInstanceOf(ProviderHttpError);
		expect(error).toMatchObject({ status: 401 });
		expect(error.message).toContain("Invalid or revoked API key.");
		expect(is(classify(error), Flag.AuthFailed)).toBe(true);
		expect(requests).toEqual([{ url: MODELS_URL, method: "GET", authorization: `Bearer ${API_KEY}` }]);
	});

	it("resolves to the key when the models endpoint accepts it", async () => {
		const { fetch, requests } = recordingFetch(() => Response.json({ object: "list", data: [] }));

		const key = await loginOpenKodo({ onPrompt: async () => API_KEY, fetch });

		expect(key).toBe(API_KEY);
		expect(requests).toEqual([{ url: MODELS_URL, method: "GET", authorization: `Bearer ${API_KEY}` }]);
	});
});
