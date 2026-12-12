import { expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { withEnv, withOfficialAnthropicEndpoint } from "./helpers";
import { captureFetch, modelFixture, userContext } from "./helpers/uai9";

const spec = { id: "claude-sonnet-4-5", api: "anthropic-messages", reasoning: true } as const;
const official = modelFixture({ ...spec, provider: "anthropic", baseUrl: "https://api.anthropic.com" });
const thirdParty = modelFixture({ ...spec, provider: "umans", baseUrl: "https://api.code.umans.ai" });
withOfficialAnthropicEndpoint();

// The official 2026-10-21 API rejects temperature, top_p, and top_k.
it.each([
	[official, "sk-ant-api-test", undefined, false],
	[official, "sk-ant-api-test", "2026-10-21", true],
	[official, "sk-ant-oat-test", "2026-10-21", true],
	[thirdParty, "sk-third-party", "2026-10-21", false],
	[official, "sk-ant-api-test", "2030-01-01", false],
] as const)(
	"selects Anthropic API version and supported sampling fields for %s / %s / %s",
	async (model, apiKey, override, upgraded) => {
		await withEnv({ PI_ANTHROPIC_API_VERSION: override }, async () => {
			const { fetch, requests } = captureFetch(() =>
				Response.json({ error: { type: "invalid_request_error", message: "x" } }, { status: 400 }),
			);
			await streamAnthropic(model, userContext("Hi"), {
				apiKey,
				thinkingEnabled: false,
				temperature: 0.2,
				topP: 0.3,
				topK: 4,
				fetch,
			}).result();
			const { headers, body } = requests[0];
			expect(headers.get("anthropic-version")).toBe(upgraded ? "2026-10-21" : "2023-06-01");
			if (upgraded) {
				for (const key of ["temperature", "top_p", "top_k"]) expect(body).not.toHaveProperty(key);
			} else {
				expect(body).toMatchObject({ temperature: 0.2, top_p: 0.3, top_k: 4 });
			}
		});
	},
);
