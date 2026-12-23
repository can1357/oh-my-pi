import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AuthStorage } from "../src/session/auth-storage";

function measure(label: string, read: () => readonly unknown[], iterations: number): void {
	const expected = read().length;
	const samples: number[] = [];
	for (let run = 0; run < 10; run++) {
		let rows = 0;
		const start = Bun.nanoseconds();
		for (let i = 0; i < iterations; i++) rows += read().length;
		const elapsed = Bun.nanoseconds() - start;
		if (rows !== expected * iterations) throw new Error(`Unstable result for ${label}`);
		if (run > 0) samples.push(elapsed / iterations);
	}
	samples.sort((a, b) => a - b);
	console.log(`${label}: ${samples[4].toFixed(1)} ns/read (${expected} rows)`);
}

const auth = await AuthStorage.create(":memory:");
try {
	const registry = new ModelRegistry(auth, undefined, {
		settings: Settings.isolated(),
		cacheDbPath: ":memory:",
		ignoreLocalModelConfig: true,
	});
	const provider = "bench-local";
	registry.registerProvider(provider, {
		api: "openai-completions",
		apiKey: "test-key",
		baseUrl: "https://example.invalid/v1",
		models: [
			{
				id: "single",
				name: "Single",
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8192,
				maxTokens: 1024,
			},
		],
	});
	const scope = new Set([provider]);
	const empty = new Set<string>();
	measure("Lazy single row", () => registry.getProviderModels(provider), 100_000);
	measure("Lazy miss", () => registry.getProviderModels("bench-missing"), 100_000);
	console.log(`Full catalog: ${registry.getAll("all").length} rows`);
	measure("Provider listing", () => registry.getProviderModels(provider), 500);
	measure("Available chat", () => registry.getAvailableForProviders(scope), 500);
	measure("Empty scope", () => registry.getAvailableForProviders(empty), 500);
	auth.keys.setRuntime("openrouter", "test-key");
	const gateway = new Set(["openrouter"]);
	measure("Gateway listing", () => registry.getProviderModels("openrouter"), 500);
	measure("Gateway available", () => registry.getAvailableForProviders(gateway, "all"), 500);
} finally {
	auth.close();
}
