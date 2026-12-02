import { expect, it } from "bun:test";
import { withEnv } from "./helpers";
import { expectBearerProbe, loginAttempt } from "./helpers/uai9";

const noProject = {
	COREWEAVE_PROJECT: undefined,
	WANDB_INFERENCE_PROJECT: undefined,
	WANDB_ENTITY: undefined,
	WANDB_PROJECT: undefined,
};

it.each([200, 401])("sends the project header to the CoreWeave model probe (HTTP %s)", async status => {
	await withEnv({ ...noProject, COREWEAVE_PROJECT: "team/project" }, async () => {
		const { login, requests } = loginAttempt("coreweave", " coreweave-test-key ", () =>
			Response.json({ data: [] }, { status }),
		);
		if (status === 401) {
			await expect(login()).rejects.toThrow("CoreWeave Serverless Inference API key validation failed (401)");
		} else {
			expect(await login()).toBe("coreweave-test-key");
		}
		expectBearerProbe(requests, "https://api.inference.wandb.ai/v1/models", "coreweave-test-key");
		expect(requests[0].headers.get("OpenAI-Project")).toBe("team/project");
	});
});

it("rejects a missing CoreWeave project before sending credentials", async () => {
	await withEnv(noProject, async () => {
		const { login, requests } = loginAttempt("coreweave", "coreweave-test-key");
		await expect(login()).rejects.toThrow("Set COREWEAVE_PROJECT=<team>/<project>");
		expect(requests).toEqual([]);
	});
});
