import { AuthStorage, getCustomApi } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { loadCliExtensionProviders } from "../../src/sdk";

const settings = await Settings.init({
	inMemory: true,
	cwd: process.cwd(),
	overrides: { extensions: [], disabledExtensions: [] },
});
const authStorage = await AuthStorage.create(":memory:");
const modelRegistry = new ModelRegistry(authStorage);
try {
	await loadCliExtensionProviders(modelRegistry, settings, process.cwd(), { disableExtensionDiscovery: true });
	const model = modelRegistry
		.getAll("all")
		.find(item => item.provider === "antigravity" && item.id === "gemini-4-carbon");
	if (!model) throw new Error("Antigravity chat model was not registered.");
	const api = getCustomApi(model.api);
	if (!api) throw new Error("Antigravity custom API was not registered.");
	const stream = api.streamSimple(
		model,
		{
			systemPrompt: ["System prompt"],
			messages: [{ role: "user", content: "Reply with CLI_OK", timestamp: Date.now() }],
		},
		{ sessionId: "antigravity-cli-probe" },
	);
	let text = "";
	let error = "";
	for await (const event of stream) {
		if (event.type === "text_delta") text += event.delta;
		else if (event.type === "error") error = event.error.errorMessage ?? "stream error";
	}
	if (error) throw new Error(error);
	console.log(`TEXT:${text}`);
} finally {
	authStorage.close();
	resetSettingsForTest();
}
