import { expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();
const PROVIDER = "fresh-quota-test";
const DISCOVERED_KEY = "installed-in-discovery";
const DISCOVERED_BASE_URL = "https://new.invalid/v1";

/** Installs the first gateway key while resolving the provider endpoint, like an SDK/extension override. */
class DiscoveryRegistry extends ModelRegistry {
	override getProviderBaseUrl(provider: string): string | undefined {
		if (provider !== PROVIDER) return super.getProviderBaseUrl(provider);
		this.authStorage.keys.setConfig(provider, DISCOVERED_KEY);
		return DISCOVERED_BASE_URL;
	}
}

test("session usage fetches with the key and endpoint installed during provider discovery", async () => {
	const auth = await AuthStorage.create(":memory:", { usageProviderResolver: () => undefined });
	h.defer(() => auth.close());
	const seen: UsageFetchParams[] = [];
	auth.usage.setProvider(PROVIDER, {
		id: PROVIDER,
		async fetchUsage(params) {
			seen.push(params);
			return null;
		},
	});
	const { session } = h.create({ modelRegistry: new DiscoveryRegistry(auth, h.dir.join("models.yml")) });

	await session.fetchUsageReports(undefined, true);

	expect(seen).toMatchObject([
		{ baseUrl: DISCOVERED_BASE_URL, credential: { type: "api_key", apiKey: DISCOVERED_KEY } },
	]);
});
