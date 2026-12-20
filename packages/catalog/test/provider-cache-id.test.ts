import { expect, test } from "bun:test";
import {
	isCredentialScopedModelCacheProvider,
	PROVIDER_DESCRIPTORS,
	resolveModelCacheProviderId,
} from "@oh-my-pi/pi-catalog/provider-models";
import { openaiCodexModelManagerOptions, subqModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/special";
import { getCodexClientVersion } from "@oh-my-pi/pi-catalog/wire/codex-version";

const scope = (providerId: string, apiKey?: string, baseUrl?: string) =>
	resolveModelCacheProviderId(providerId, { apiKey, baseUrl });
const jwt = (claims: Record<string, unknown>) =>
	`${Buffer.from('{"alg":"HS256"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

test("lightweight cache resolver matches every descriptor default and scoped inputs", () => {
	for (const descriptor of PROVIDER_DESCRIPTORS) {
		const options = descriptor.createModelManagerOptions({});
		expect(resolveModelCacheProviderId(descriptor.providerId)).toBe(options.cacheProviderId ?? descriptor.providerId);
	}
	const scoped = {
		litellm: "http://litellm.example:4100/v1",
		ollama: "http://ollama.example:11434/v1/",
		"muse-code": "https://api.meta.example/subscriber/v1",
		"opencode-go": "https://opencode.example/go",
		"opencode-zen": "https://opencode.example/zen/v1/",
		vllm: "http://vllm.example:8000/v1",
		stencil: "https://pass.example/team/v1",
		coreweave: "https://gateway.example/v1",
		"gmi-cloud": "https://gateway.example/v1/",
	};
	for (const providerId in scoped) {
		const config = { apiKey: "cache-test-key", baseUrl: scoped[providerId as keyof typeof scoped] };
		const options = PROVIDER_DESCRIPTORS.find(d => d.providerId === providerId)!.createModelManagerOptions(config);
		expect(resolveModelCacheProviderId(providerId, config)).toBe(options.cacheProviderId ?? providerId);
	}
});

test("a manager that pins its cache id writes the key the startup read names at any endpoint", () => {
	// The registry reads a provider's startup cache at resolveModelCacheProviderId(provider,
	// { baseUrl }) with the configured base URL, which may lack the `/v1` a manager appends.
	// Credential-scoped providers key by their credential too, which startup does not read.
	const mismatches: string[] = [];
	for (const descriptor of PROVIDER_DESCRIPTORS) {
		if (isCredentialScopedModelCacheProvider(descriptor.providerId)) continue;
		for (const baseUrl of [undefined, "https://gateway.example", "https://gateway.example/v1"]) {
			const written = descriptor.createModelManagerOptions({ baseUrl }).cacheProviderId;
			if (written === undefined) continue;
			const read = resolveModelCacheProviderId(descriptor.providerId, { baseUrl });
			if (written !== read) mismatches.push(`${descriptor.providerId} at ${baseUrl}: ${written} != ${read}`);
		}
	}
	expect(mismatches).toEqual([]);
});

test.each([
	["litellm", "https://proxy.example/team/v1", "https://proxy.example/team/v1/", "https://proxy.example/other/v1"],
	["muse-code", "https://api.meta.ai/v1", "https://api.meta.ai/v1", "https://proxy.example/meta/v1"],
	["stencil", "https://pass.example/team", "https://pass.example/team/v1/", "https://pass.example/other"],
	["cursor", "https://api2.cursor.sh/", "https://api2.cursor.sh", "https://cursor-proxy.example"],
])(
	"%s cache scope isolates credentials and endpoints without exposing the key",
	(providerId, url, sameUrl, otherUrl) => {
		const accountA = scope(providerId, "account-a-key", url);
		expect(accountA).toBe(scope(providerId, "account-a-key", sameUrl));
		expect(accountA).not.toBe(scope(providerId, "account-b-key", url));
		expect(accountA).not.toBe(scope(providerId, "account-a-key", otherUrl));
		expect(accountA).not.toContain("account-a-key");
		if (providerId === "cursor") expect(accountA).not.toContain("api2.cursor.sh");
	},
);

test("SubQ cache scope isolates credentials and endpoints without exposing the key", () => {
	expect(isCredentialScopedModelCacheProvider("subq")).toBe(true);
	const key = "subq-cache-test-key";
	const baseUrl = "https://proxy.example/subq/v1";
	const scoped = scope("subq", key, baseUrl);
	expect(scoped).toBe(resolveModelCacheProviderId("subq", { apiKey: key, baseUrl }));
	expect(subqModelManagerOptions({ apiKey: key, baseUrl }).cacheProviderId).toBe(scoped);
	expect(scoped).not.toBe(scope("subq", "other-key", baseUrl));
	expect(scoped).not.toBe(scope("subq", key));
	expect(scoped).not.toContain(key);
});

test("canonical-reference consumers invalidate pre-isolation cache rows", () => {
	for (const providerId of ["siliconflow", "siliconflow-cn"]) {
		expect(resolveModelCacheProviderId(providerId)).toBe(`${providerId}:models-v1`);
	}
	// GMI Cloud's namespace follows its endpoint, and reads neither earlier namespace.
	const gmi = resolveModelCacheProviderId("gmi-cloud");
	expect(["gmi-cloud", "gmi-cloud:models-v1"]).not.toContain(gmi);
	expect(resolveModelCacheProviderId("gmi-cloud", { baseUrl: "https://api.gmi-serving.com/v1/" })).toBe(gmi);
	expect(resolveModelCacheProviderId("gmi-cloud", { baseUrl: "https://gateway.example/v1" })).not.toBe(gmi);
});

test("ollama cache scope preserves reverse-proxy path prefixes", () => {
	const teamA = scope("ollama", undefined, "https://proxy.example/team-a/v1/");
	expect(scope("ollama", undefined, "https://proxy.example/team-a")).toBe(teamA);
	expect(scope("ollama", undefined, "https://proxy.example/team-a/")).toBe(teamA);
	expect(scope("ollama", undefined, "https://proxy.example/team-b/v1")).not.toBe(teamA);
});

test.each([
	["cursor", "https://api2.cursor.sh", { sub: "auth0|user_a" }, { sub: "auth0|user_b" }],
	["kimi-code", undefined, { sub: "user-a", jti: "token-1" }, { sub: "user-b", jti: "token-1" }],
])("%s cache scope survives access-token refresh for the same account", (providerId, baseUrl, userA, userB) => {
	const issued = { exp: 1_900_000_000, iat: 1_800_000_000 };
	const refreshed = { exp: 1_900_086_400, iat: 1_800_086_400, ...("jti" in userA ? { jti: "token-2" } : {}) };
	const before = scope(providerId, jwt({ ...userA, ...issued }), baseUrl);
	expect(scope(providerId, jwt({ ...userA, ...refreshed }), baseUrl)).toBe(before);
	expect(scope(providerId, jwt({ ...userB, ...issued }), baseUrl)).not.toBe(before);
	expect(before).not.toContain(userA.sub);
});

test("Codex cache scope follows a gateway baseUrl and shares one official namespace (#13830)", () => {
	const official = resolveModelCacheProviderId("openai-codex");
	// The registry reads the official row whether or not it passes the bundled baseUrl.
	expect(scope("openai-codex", undefined, "https://chatgpt.com/backend-api/")).toBe(official);
	const gateway = openaiCodexModelManagerOptions({ baseUrl: "https://codex-proxy.example/backend-api" });
	expect(gateway.cacheProviderId).toBe(scope("openai-codex", undefined, "https://codex-proxy.example/backend-api/"));
	expect(gateway.cacheProviderId).not.toBe(official);
});

test("Codex namespaces that skip the /models fallback move past rows earlier builds wrote; gateway rows stay (#20269)", () => {
	const legacyHashed = (baseUrl: string) =>
		`openai-codex:${getCodexClientVersion()}:${Bun.hash(baseUrl).toString(36)}`;
	// A non-bundled official-host URL also loses the fallback, so its older row may hold the Web roster.
	const officialSubpath = "https://chatgpt.com/backend-api/codex";
	expect(scope("openai-codex", undefined, officialSubpath)).not.toBe(legacyHashed(officialSubpath));
	// A gateway still probes `/models`, so its earlier cached roster stays readable after upgrade.
	const gateway = "https://codex-proxy.example/backend-api";
	expect(scope("openai-codex", undefined, gateway)).toBe(legacyHashed(gateway));
});
