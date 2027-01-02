import { expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();
const PROVIDER = "fresh-quota-test";
const DISCOVERED_KEY = "installed-in-discovery";
const DISCOVERED_BASE_URL = "https://new.invalid/v1";

test.each([
	{ label: "before a refresh", timing: "before" },
	{ label: "during a refresh", timing: "during" },
	{ label: "behind a once-only getter", timing: "once-getter" },
] as const)("session usage honors a resolver installed $label", async ({ timing }) => {
	const auth = await AuthStorage.create(":memory:", { usageProviderResolver: () => undefined });
	h.defer(() => auth.close());
	// The registry adds LiteLLM independently of usageProviderResolver. Don't probe an ambient gateway.
	const registry = new ModelRegistry(auth, h.dir.join("models.yml"), {
		settings: Settings.isolated({ disabledProviders: ["litellm"] }),
	});
	const { session } = h.create({ modelRegistry: registry });
	const seen: UsageFetchParams[] = [];
	// Resolving the first adapter's key yields before the gateway is visited.
	if (timing === "during") {
		auth.usage.setProvider("first", { id: "first", fetchUsage: async () => null }, "first-key");
	}
	auth.usage.setProvider(PROVIDER, {
		id: PROVIDER,
		async fetchUsage(params) {
			seen.push(params);
			return null;
		},
	});

	const pending = timing === "during" ? session.fetchUsageReports(undefined, true) : undefined;
	const builtin = registry.getProviderBaseUrl.bind(registry);
	const install = (provider: string): string | undefined => {
		if (provider !== PROVIDER) return builtin(provider);
		auth.keys.setConfig(provider, DISCOVERED_KEY);
		return DISCOVERED_BASE_URL;
	};
	if (timing === "once-getter") {
		Object.defineProperty(registry, "getProviderBaseUrl", {
			configurable: true,
			get() {
				Object.defineProperty(registry, "getProviderBaseUrl", { value: builtin });
				return install;
			},
		});
	} else {
		registry.getProviderBaseUrl = install;
	}
	await (pending ?? session.fetchUsageReports(undefined, true));

	expect(seen).toMatchObject([
		{ baseUrl: DISCOVERED_BASE_URL, credential: { type: "api_key", apiKey: DISCOVERED_KEY } },
	]);
});
