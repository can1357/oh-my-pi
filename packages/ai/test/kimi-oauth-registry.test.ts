import { expect, it } from "bun:test";
import { withEnv } from "./helpers";
import { captureFetch, loginWith } from "./helpers/uai9";

const hosts = {
	KIMI_GLOBAL_OAUTH_HOST: "global",
	KIMI_GLOBAL_AUTH_HOST: "global-auth",
	KIMI_CODE_OAUTH_HOST: "shared-code",
	KIMI_OAUTH_HOST: "shared-legacy",
} as const;
const keys = Object.keys(hosts) as Array<keyof typeof hosts>;

it.each([
	["kimi-code-global", 0, "global.example"],
	["kimi-code-global", 1, "global-auth.example"],
	["kimi-code-global", 2, "shared-code.example"],
	["kimi-code-global", 3, "shared-legacy.example"],
	["kimi-code-global", 4, "auth.kimi.ai"],
	["kimi-code", 4, "auth.kimi.com"],
	["kimi-code", 3, "shared-legacy.example"],
] as const)("resolves %s OAuth host with only aliases from %d onward", async (provider, start, expected) => {
	const overrides = Object.fromEntries(
		keys.map((key, index) => [key, index >= start ? `https://${hosts[key]}.example` : undefined]),
	);
	await withEnv(overrides, async () => {
		// A failed device authorization lets us inspect the host without polling.
		const { fetch, requests } = captureFetch(() => new Response("{}", { status: 500 }));
		await expect(loginWith(provider, { fetch })).rejects.toThrow("500");
		expect(requests.map(request => request.url)).toEqual([`https://${expected}/api/oauth/device_authorization`]);
	});
});

it("does not use global-only OAuth aliases for mainland Kimi", async () => {
	await withEnv(
		{
			KIMI_GLOBAL_OAUTH_HOST: "https://global.example",
			KIMI_GLOBAL_AUTH_HOST: "https://global-auth.example",
			KIMI_CODE_OAUTH_HOST: undefined,
			KIMI_OAUTH_HOST: undefined,
		},
		async () => {
			const { fetch, requests } = captureFetch(() => new Response("{}", { status: 500 }));
			await expect(loginWith("kimi-code", { fetch })).rejects.toThrow("500");
			expect(requests.map(request => request.url)).toEqual(["https://auth.kimi.com/api/oauth/device_authorization"]);
		},
	);
});
