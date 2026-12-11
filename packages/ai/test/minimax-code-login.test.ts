import { expect, it } from "bun:test";
import { loginAttempt } from "./helpers/uai9";

it.each([
	["minimax-code", "minimax.io"],
	["minimax-code-cn", "minimaxi.com"],
])("opens and validates %s in the matching region", async (provider, domain) => {
	const { login, auth, requests } = loginAttempt(provider, " sk-test ", () => Response.json({}));
	expect(await login()).toBe("sk-test");
	expect(auth.map(info => info.url)).toEqual([`https://platform.${domain}/subscribe/token-plan`]);
	expect(requests.map(request => request.url)).toEqual([`https://api.${domain}/anthropic/v1/messages`]);
});
