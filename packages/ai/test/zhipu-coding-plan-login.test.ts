import { expect, it } from "bun:test";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

it("validates zhipu-coding-plan keys through chat completions", async () => {
	const { login, requests } = loginAttempt("zhipu-coding-plan", " zhipu-key ", () => Response.json({ choices: [] }));
	expect(await login()).toBe("zhipu-key");

	expectBearerProbe(requests, "https://open.bigmodel.cn/api/coding/paas/v4/chat/completions", "zhipu-key", "POST");
	expect(requests[0]?.headers.get("content-type")).toBe("application/json");
	expect(requests[0]?.body).toEqual({
		model: "glm-5.1",
		messages: [{ role: "user", content: "ping" }],
		max_tokens: 1,
		temperature: 0,
	});
});
