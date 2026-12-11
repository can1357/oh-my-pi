import { afterEach, beforeEach } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

/** Fresh temp dir and AuthStorage (in-memory by default) per test; read the fields inside tests and hooks. */
export function useRegistryFixture(prefix: string, createAuth = () => AuthStorage.create(":memory:")) {
	const fixture = {} as { dir: TempDir; auth: AuthStorage };
	beforeEach(async () => {
		fixture.dir = TempDir.createSync(prefix);
		fixture.auth = await createAuth();
	});
	afterEach(async () => {
		fixture.auth.close();
		// The registry's cache SQLite handle may briefly hold the dir on Windows.
		await fixture.dir.remove().catch(() => {});
	});
	return fixture;
}

/** Text-only, zero-cost model; every field can be overridden. */
export function testModel<TApi extends Api = "openai-completions">(
	spec: Partial<ModelSpec<TApi>> & { id: string },
): Model<TApi> {
	return buildModel({
		name: spec.id,
		api: "openai-completions",
		provider: "test",
		baseUrl: "https://example.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
		...spec,
	} as ModelSpec<TApi>);
}

/** Writes `{ providers }` as a models config (JSON is valid YAML) and returns the path. */
export async function writeProviders(file: string, providers: Record<string, unknown>): Promise<string> {
	await Bun.write(file, JSON.stringify({ providers }));
	return file;
}

export const offlineFetch: FetchImpl = async input => {
	throw new Error(`offline: fetched ${String(input)}`);
};

/** Resolves one request header of a registry model; undefined when the model is missing. */
export async function modelHeader(registry: ModelRegistry, provider: string, id: string, header: string) {
	const model = registry.find(provider, id);
	return model && (await registry.resolveModelHeaders(model))?.[header];
}

export function providerIds(registry: ModelRegistry, provider: string): string[] {
	return registry
		.getAll("all")
		.filter(model => model.provider === provider)
		.map(model => model.id);
}
