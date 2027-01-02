import { describe, expect, test } from "bun:test";
import { resolveOpenAIRequestSetup } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthController } from "@oh-my-pi/pi-ai/oauth/types";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

async function login(prompts: string[]) {
	const handler = getProviderDefinition("alibaba-token-plan")?.login;
	if (!handler) throw new Error("QwenCloud Token Plan login is not registered");
	const urls: string[] = [];
	const requests: Array<{ url: string; authorization: string | null }> = [];
	const options: OAuthController = {
		onAuth: ({ url }) => urls.push(url),
		onPrompt: async () => prompts.shift() ?? "",
		fetch: async (input, init) => {
			requests.push({ url: String(input), authorization: new Headers(init?.headers).get("Authorization") });
			return Response.json({ data: [] });
		},
	};
	const credential = await handler(options);
	if (typeof credential !== "string") throw new Error("Expected QwenCloud Token Plan API-key credential");
	return { credential, urls, requests };
}

function qwenModel() {
	return getBundledModel<"openai-completions">("alibaba-token-plan", "qwen3.7-plus");
}

describe("QwenCloud Token Plan login", () => {
	test.each([
		[
			["1", " sk-sp-test "],
			"https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
			"https://home.qwencloud.com/billing/subscription/token-plan-individual",
		],
		[
			["2", "sk-sp-test"],
			"https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
			"https://www.aliyun.com/benefit/scene/tokenplan",
		],
		[["3", "https://token-plan.example.com/v1/", "sk-sp-test"], "https://token-plan.example.com/v1", undefined],
	] as const)("validates the API key and routes inference for %j", async (prompts, baseUrl, subscription) => {
		const { credential, urls, requests } = await login([...prompts]);
		expect(requests).toEqual([{ url: `${baseUrl}/models`, authorization: "Bearer sk-sp-test" }]);
		if (subscription) expect(urls).toContain(subscription);
		if (prompts[0] === "1") expect(credential).toBe("sk-sp-test");
		else expect(JSON.parse(credential)).toEqual({ token: "sk-sp-test", baseUrl });
		const setup = resolveOpenAIRequestSetup(qwenModel(), { apiKey: credential, messages: [] });
		expect(setup.baseUrl).toBe(baseUrl);
		expect(setup.headers.Authorization).toBe("Bearer sk-sp-test");
	});

	test("stores an optional console Cookie without sending it to inference", async () => {
		const cookie = `session_id=test; login_aliyunid_csrf=csrf-token; tfstk=${"a".repeat(1200)}`;
		const { credential } = await login(["1", "sk-sp-test", `Cookie: ${cookie}`]);
		expect(JSON.parse(credential)).toEqual({ token: "sk-sp-test", cookie });
		const setup = resolveOpenAIRequestSetup(qwenModel(), { apiKey: credential, messages: [] });
		expect(setup.headers.Authorization).toBe("Bearer sk-sp-test");
		expect(JSON.stringify(setup)).not.toContain("session_id=test");
	});

	test.each([
		["truncated", `tfstk=${"a".repeat(1017)}…`, "appears truncated"],
		["non-Latin-1", "session_id=测试", "cannot be sent"],
		["CRLF", "session_id=test\r\nother=value", "cannot be sent"],
		["NUL", "session_id=test\0value", "cannot be sent"],
	])("rejects an invalid quota Cookie before saving the credential (%s)", async (_case, cookie, reason) => {
		await expect(login(["2", "sk-sp-test", cookie])).rejects.toThrow(reason);
	});

	test("rejects a single cookie value with actionable guidance", async () => {
		await expect(login(["1", "sk-sp-test", "5123456789012345"])).rejects.toThrow(
			"cs-data.qwencloud.com usage request",
		);
	});

	test("rejects malformed compound credentials before inference setup", () => {
		const model = qwenModel();

		for (const apiKey of [
			'  {"token":"sk-sp-test","cookie":"session=secret"',
			'"token":"sk-sp-test","cookie":"session=secret"}',
		]) {
			expect(() => resolveOpenAIRequestSetup(model, { apiKey, messages: [] })).toThrow(
				"Invalid QwenCloud Token Plan credential",
			);
		}
	});

	test("never falls back to the generic OPENAI_API_KEY as the QwenCloud bearer", () => {
		const model = qwenModel();

		const previous = Bun.env.OPENAI_API_KEY;
		Bun.env.OPENAI_API_KEY = "sk-generic-openai-secret";
		try {
			expect(() => resolveOpenAIRequestSetup(model, { messages: [] })).toThrow(
				"No API key for provider: alibaba-token-plan",
			);
		} finally {
			if (previous === undefined) delete Bun.env.OPENAI_API_KEY;
			else Bun.env.OPENAI_API_KEY = previous;
		}
	});

	test("registers Token Plan separately from the legacy Alibaba Coding Plan", () => {
		const providers = getOAuthProviders();
		expect(providers.find(provider => provider.id === "alibaba-token-plan")).toMatchObject({
			available: true,
		});
		expect(providers.some(provider => provider.id === "alibaba-coding-plan")).toBe(true);
	});
});
