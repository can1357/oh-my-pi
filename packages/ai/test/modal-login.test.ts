import { expect, it } from "bun:test";
import { withEnv } from "./helpers";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

const endpoint = "https://ep-foo.us-west.modal.direct";

it.each([
	[`${endpoint}/`, endpoint],
	[`${endpoint}/v1`, endpoint],
	[undefined, "https://inference.us-west.modal.direct"],
])("uses the correct /v1/models endpoint for MODAL_BASE_URL=%s", async (base, expected) => {
	await withEnv({ MODAL_BASE_URL: base }, async () => {
		const { login, requests } = loginAttempt("modal", " wk-test.ws-secret ", () => Response.json({ data: [] }));
		expect(await login()).toBe("wk-test.ws-secret");
		expectBearerProbe(requests, `${expected}/v1/models`, "wk-test.ws-secret");
	});
});

it("rejects keys refused by the configured modal endpoint", async () => {
	await withEnv({ MODAL_BASE_URL: endpoint }, async () => {
		const { login, requests } = loginAttempt("modal", "wk-test.ws-secret", () => new Response(null, { status: 401 }));
		await expect(login()).rejects.toThrow("401");
		expectBearerProbe(requests, `${endpoint}/v1/models`, "wk-test.ws-secret");
	});
});
