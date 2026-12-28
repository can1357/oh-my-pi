import { expect, test } from "bun:test";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { expectBearerProbe, inspectPayload, loginAttempt, userContext } from "./helpers/uai9";

const model = buildModel(seedModels<"openai-responses">("meta")[0]!);

test.each([Effort.XHigh, Effort.Minimal])(
	"sends Meta native %s effort and requests encrypted replay state",
	async reasoning => {
		const { payload } = await inspectPayload<{ reasoning: unknown; include: unknown }>(observer =>
			streamOpenAIResponses(model, userContext("hello"), { ...observer, apiKey: "meta-test-key", reasoning }),
		);
		expect(payload.reasoning).toEqual({ effort: reasoning, summary: "auto" });
		expect(payload.include).toEqual(["reasoning.encrypted_content"]);
	},
);

test("validates Meta keys against the models endpoint without running inference", async () => {
	const { login, requests } = loginAttempt("meta", " meta-test-key ", () => Response.json({ data: [] }));
	expect(await login()).toBe("meta-test-key");
	expectBearerProbe(requests, "https://api.meta.ai/v1/models", "meta-test-key");
});
