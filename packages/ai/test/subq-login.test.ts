import { describe, expect, it } from "bun:test";
import { getProviderDefinition } from "../src/registry/registry";
import type { FetchImpl } from "../src/types";

const login = getProviderDefinition("subq")?.login;
if (!login) throw new Error("SubQ login is not registered");

describe("SubQ API-key login", () => {
	it("returns the pasted key after the systemone probe succeeds", async () => {
		let url: string | undefined;
		let init: RequestInit | undefined;
		const fetch: FetchImpl = async (input, requestInit) => {
			url = String(input);
			init = requestInit;
			return Response.json({ answers: { valid: { type: "noul", noul: 0.99 } } });
		};

		const key = "sk-subq-test-key";
		const result = await login({
			onAuth: () => {},
			onPrompt: async () => `  ${key}  `,
			fetch,
		});

		expect(result).toBe(key);
		expect(url).toBe("https://api.subq.ai/v1/systemone");
		expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${key}`);
		expect(JSON.parse(String(init?.body))).toMatchObject({
			model: "subq-snap-latest",
			state: "API key validation.",
		});
	});
});
