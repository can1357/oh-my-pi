import { expect, it } from "bun:test";
import { loginAttempt } from "./helpers/uai9";

it("opens Exa key settings and trims the pasted key without calling inference", async () => {
	const { login, auth, requests } = loginAttempt("exa", "  exa-test-key  ");
	expect(await login()).toBe("exa-test-key");
	expect(auth.map(info => info.url)).toEqual(["https://dashboard.exa.ai/api-keys"]);
	expect(requests).toEqual([]);
});
