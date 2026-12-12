/**
 * A deployment declares GPT-6.2 in `models.yml`, at a gateway or at api.openai.com, with or without the
 * per-model developer-role override. The append-only session behaviour keys on the resolved model, so each
 * address must resolve GPT-6.2's prefix binding (and GPT-6.1's absence of one) from the catalog rule.
 */
import { describe, expect, test } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	apiOpenAIModelsYml,
	appendOnlyGatewayModelsYml,
	firstSerializedDifference,
	OPENAI_BASE_URL,
	RESPONSES_GATEWAY_BASE_URL,
} from "../helpers/openai-gateway";

const CASES = [
	{ id: "gpt-6.2-sol", prefixBinding: true },
	{ id: "gpt-6.2-astra", prefixBinding: true },
	{ id: "gpt-6.1-sol", prefixBinding: undefined },
];

for (const [baseUrl, modelsYml] of [
	[RESPONSES_GATEWAY_BASE_URL, appendOnlyGatewayModelsYml],
	[OPENAI_BASE_URL, apiOpenAIModelsYml],
] as const) {
	describe(`models.yml prefix binding at ${baseUrl}`, () => {
		for (const developerOverride of [true, false]) {
			for (const { id, prefixBinding } of CASES) {
				const fixture = developerOverride ? "with developer override" : "without developer override";
				test(`${id} ${fixture} resolves prefixBinding=${prefixBinding}`, async () => {
					await using temp = await TempDir.create();
					const modelsPath = temp.join("models.yml");
					await Bun.write(modelsPath, modelsYml(developerOverride));
					const authStorage = createInMemoryAuthStorage();
					try {
						const registry = new ModelRegistry(authStorage, modelsPath, { settings: Settings.isolated() });
						expect(registry.getError()).toBeUndefined();
						const model = registry.find("openai", id);
						if (!model) throw new Error(`${id} at ${baseUrl} is missing from the registry`);
						expect(model.baseUrl).toBe(baseUrl);
						expect(model.api).toBe("openai-responses");
						expect(model.compat).toMatchObject({
							supportsDeveloperRole:
								baseUrl === OPENAI_BASE_URL || (developerOverride && prefixBinding === true),
						});
						if (model.thinking?.prefixBinding === prefixBinding) return;
						const expected = JSON.stringify({ ...model.thinking, prefixBinding });
						const actual = JSON.stringify(model.thinking);
						const byte = firstSerializedDifference(expected, actual);
						throw new Error(
							`${id} at ${baseUrl} (${fixture}) resolved prefixBinding=${model.thinking?.prefixBinding}, expected ${prefixBinding}; first difference at byte ${byte} in thinking (expected ${expected}, resolved ${actual})`,
						);
					} finally {
						authStorage.close();
					}
				});
			}
		}
	});
}
