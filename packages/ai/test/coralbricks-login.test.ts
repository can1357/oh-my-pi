import { expect, it } from "bun:test";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

const meteredRoster = {
	data: [{ id: "deepseek-v4.1-flash" }, { id: "deepseek-v4.1-flash-fast" }, { id: "deepseek-v4.1-flash-value" }],
};
const subscriptionRoster = {
	data: [{ id: "deepseek-v4.1-flash-value" }, { id: "qwen4-35b-a3b-value" }],
};

it("requires the metered default model for metered keys", async () => {
	const { login, requests } = loginAttempt("coralbricks", " cb-test-key ", () => Response.json(meteredRoster));
	expect(await login()).toBe("cb-test-key");
	expectBearerProbe(requests, "https://inference.coralbricks.ai/v1/models", "cb-test-key");
});

it("rejects a subscription roster on metered login", async () => {
	const { login } = loginAttempt("coralbricks", "cb-sub-key", () => Response.json(subscriptionRoster));
	await expect(login()).rejects.toThrow('does not list required model "deepseek-v4.1-flash"');
});

it("validates CoralBricks subscription keys", async () => {
	const subscription = loginAttempt("coralbricks-subscription", " cb-sub-key ", () =>
		Response.json(subscriptionRoster),
	);
	expect(await subscription.login()).toBe("cb-sub-key");
	expectBearerProbe(subscription.requests, "https://inference.coralbricks.ai/v1/models", "cb-sub-key");
});

it("surfaces CoralBricks's validation failure", async () => {
	const { login } = loginAttempt("coralbricks", "invalid-key", () => new Response("invalid_api_key", { status: 401 }));
	await expect(login()).rejects.toThrow("CoralBricks API key validation failed (401)");
});
