import { expect, it, spyOn } from "bun:test";
import { loginXiaomi } from "@oh-my-pi/pi-ai/registry/oauth/xiaomi";
import * as authRules from "@oh-my-pi/pi-catalog/compat/auth";
import { captureFetch, expectBearerProbe } from "./helpers/uai9";

const authPolicyFor = authRules.authPolicyFor;
const regions = ["sgp", "ams", "cn"];
const probeUrl = (region: string) => `https://${region}-probe.invalid/v1`;
const probeModel = (region: string) => `${region}-plan-validation`;

it("tries each region's auth probe rather than the catalog model endpoint", async () => {
	using _spy = spyOn(authRules, "authPolicyFor").mockImplementation(provider => {
		const policy = authPolicyFor(provider);
		const region = regions.find(region => provider === `xiaomi-token-plan-${region}`);
		if (!region || policy?.login?.kind !== "api-key" || policy.login.validate?.kind !== "chat-completions")
			return policy;
		const validate = { ...policy.login.validate, baseUrl: probeUrl(region), model: probeModel(region) };
		return { ...policy, login: { ...policy.login, validate } };
	});
	const { fetch, requests } = captureFetch(
		({ url }) => new Response("{}", { status: url.startsWith(probeUrl("cn")) ? 200 : 401 }),
	);
	await loginXiaomi({ onPrompt: async () => "tp-test-key", fetch });
	expect(requests.map(({ url, body }) => [url, (body as { model: string }).model])).toEqual(
		regions.map(region => [`${probeUrl(region)}/chat/completions`, probeModel(region)]),
	);
});

it("gives AMS its own fresh timeout signal after the SGP probe times out", async () => {
	const { fetch, requests } = captureFetch(() => {
		if (requests.length === 1) throw new DOMException("The operation timed out", "AbortError");
		return Response.json({});
	});
	await loginXiaomi({ onPrompt: async () => "tp-test-key", fetch });
	const signals = requests.map(request => request.signal);
	expect(signals).toEqual([expect.any(AbortSignal), expect.any(AbortSignal)]);
	expect(signals[0]).not.toBe(signals[1]);
	expect(signals[1]?.aborted).toBe(false);
});

it("uses the live MiMo model and Bearer auth for ordinary sk- keys", async () => {
	const { fetch, requests } = captureFetch(() => Response.json({}));
	await loginXiaomi({ onPrompt: async () => "sk-test-key", fetch });
	expectBearerProbe(requests, "https://api.xiaomimimo.com/v1/chat/completions", "sk-test-key", "POST");
	expect(requests[0]?.body).toMatchObject({ model: "mimo-v2.6-flash" });
	expect(requests[0]?.headers.has("x-api-key")).toBe(false);
});
