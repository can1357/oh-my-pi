import { expect, test } from "bun:test";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { pickDefaultAvailableModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { restoreEnvValue } from "./helpers/settings-test-state";

const aws = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_BEARER_TOKEN_BEDROCK"] as const;

test.each([
	["no credentials", [undefined, undefined, undefined], "anthropic", false],
	["ambient AWS source", ["test-ambient-access", "test-ambient-secret", undefined], "anthropic", false],
	["Bedrock bearer token", [undefined, undefined, "test-bedrock-token"], "amazon-bedrock", true],
] as const)("picks the provider that can authenticate (#9967; %s)", async (scenario, values, provider, concrete) => {
	const saved = aws.map(key => process.env[key]);
	for (const [index, key] of aws.entries()) restoreEnvValue(key, values[index]);
	using dir = TempDir.createSync("omp-ambient-bedrock-");
	const auth = createInMemoryAuthStorage();
	try {
		await auth.credentials.set("anthropic", [{ type: "api_key", key: "test-anthropic-key" }]);
		const registry = new ModelRegistry(auth, dir.join("models.yml"), { cacheDbPath: ":memory:" });
		const models = registry
			.getAvailable()
			.filter(model => model.provider === "amazon-bedrock" || model.provider === "anthropic");
		if (scenario === "ambient AWS source") {
			// Without the auth hint, catalog order would pick the unusable Bedrock default.
			expect(pickDefaultAvailableModel(models)?.provider).toBe("amazon-bedrock");
		}
		expect(registry.hasConcreteAuth("amazon-bedrock")).toBe(concrete);
		const picked = pickDefaultAvailableModel(models, id => registry.hasConcreteAuth(id));
		expect(picked).toMatchObject({ provider, id: DEFAULT_MODEL_PER_PROVIDER[provider] });
	} finally {
		auth.close();
		for (const [index, key] of aws.entries()) restoreEnvValue(key, saved[index]);
	}
});
