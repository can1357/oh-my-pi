import { expect, it } from "bun:test";
import { withEnv } from "./helpers";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

const endpoint = "https://typesafe.example.test";

it.each([
	[`${endpoint}/`, endpoint],
	[undefined, "https://api.typesafe.ai"],
])("uses the correct /v1/models endpoint for TYPESAFE_BASE_URL=%s", async (base, expected) => {
	await withEnv({ TYPESAFE_BASE_URL: base }, async () => {
		const { login, requests } = loginAttempt("typesafe", " sk-test ", () => Response.json({ data: [] }));
		expect(await login()).toBe("sk-test");
		expectBearerProbe(requests, `${expected}/v1/models`, "sk-test");
	});
});

it("rejects keys refused by the configured typesafe endpoint", async () => {
	await withEnv({ TYPESAFE_BASE_URL: endpoint }, async () => {
		const { login, requests } = loginAttempt("typesafe", "sk-test", () => new Response(null, { status: 401 }));
		await expect(login()).rejects.toThrow("401");
		expectBearerProbe(requests, `${endpoint}/v1/models`, "sk-test");
	});
});
