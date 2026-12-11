import { expect, it } from "bun:test";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

it("validates Synthetic keys through the model listing without requiring model entitlement", async () => {
	const { login, requests } = loginAttempt("synthetic", " sk-synthetic-test ", () => Response.json({ data: [] }));
	expect(await login()).toBe("sk-synthetic-test");
	expectBearerProbe(requests, "https://api.synthetic.new/openai/v1/models", "sk-synthetic-test");
});
