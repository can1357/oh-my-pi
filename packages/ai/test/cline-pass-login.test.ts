import { expect, it } from "bun:test";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { mockFetch } from "./helpers/fetch-mock";

it("opens the dashboard and validates the trimmed key against the account identity route", async () => {
	const login = getProviderDefinition("cline-pass")?.login;
	if (!login) throw new Error("ClinePass login is not registered");
	const urls: string[] = [];
	const requests: Request[] = [];
	const key = await login({
		onAuth: info => urls.push(info.url),
		onPrompt: async () => "  sk_test  ",
		fetch: mockFetch((input, init) => {
			requests.push(input instanceof Request ? new Request(input, init) : new Request(String(input), init));
			return Response.json({ email: "user@example.com" });
		}),
	});
	expect(key).toBe("sk_test");
	expect(urls).toEqual(["https://app.cline.bot/dashboard/account"]);
	expect(requests).toHaveLength(1);
	expect(requests[0]).toMatchObject({ url: "https://api.cline.bot/api/v1/users/me", method: "GET", body: null });
	expect(requests[0]?.headers.get("Authorization")).toBe("Bearer sk_test");
});
