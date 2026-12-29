import type { Api, ModelSpec, Provider } from "@oh-my-pi/pi-catalog/types";
import { TempDir } from "@oh-my-pi/pi-utils";

export function fixtureModel<T extends Api>(
	id: string,
	api: T,
	provider: Provider,
	overrides: Partial<ModelSpec<T>> = {},
): ModelSpec<T> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...overrides,
	} as ModelSpec<T>;
}

export async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
	await using temp = await TempDir.create("catalog-test-");
	return await run(temp.path());
}
