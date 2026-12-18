import { expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { getModelMatchPreferences, resolveCliModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadCliExtensionProviders } from "@oh-my-pi/pi-coding-agent/sdk";
import { TempDir } from "@oh-my-pi/pi-utils";

test("loadCliExtensionProviders makes one-shot CLI selectors resolve registered providers", async () => {
	await using tmp = await TempDir.create("cli-ext-providers-");
	const extPath = tmp.join("ext.ts");
	await Bun.write(
		extPath,
		`export default function (pi) {
	pi.registerProvider("bench-gw", {
		baseUrl: "https://example.com/v1",
		apiKey: "literal-test-key",
		api: "openai-completions",
		models: [{
			id: "bench-model",
			name: "Bench Model",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		}],
	});
}
`,
	);
	const authStorage = await AuthStorage.create(":memory:");
	try {
		const settings = await Settings.init({
			inMemory: true,
			cwd: tmp.path(),
			overrides: { extensions: [extPath], disabledExtensions: [] },
		});
		const modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
		const preferences = getModelMatchPreferences(settings);
		const resolve = () => resolveCliModel({ cliModel: "bench-gw/bench-model", modelRegistry, preferences });
		expect(resolve().model).toBeUndefined();

		await loadCliExtensionProviders(modelRegistry, settings, tmp.path(), {
			disableExtensionDiscovery: true,
			additionalExtensionPaths: [extPath],
		});

		const result = resolve();
		expect(result.model).toMatchObject({ provider: "bench-gw", id: "bench-model" });
		expect(result.error).toBeUndefined();
	} finally {
		authStorage.close();
		resetSettingsForTest();
	}
});
