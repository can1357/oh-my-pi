import { afterEach, describe, expect, it, vi } from "bun:test";
import type { OAuthRefreshReason } from "@oh-my-pi/pi-ai/auth/types";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const ACCESS = `${encode({ alg: "none" })}.${encode({
	exp: Math.floor(Date.now() / 1000) + 3600,
	"https://api.openai.com/auth": { chatgpt_account_id: "acct_1" },
})}.sig`;

/** Runs `provider`'s refresh against `response` and returns the first token request body. */
async function refreshBody(provider: string, response: () => Response, reason?: OAuthRefreshReason): Promise<string> {
	let body: string | undefined;
	vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (_input: string | URL | Request, init?: RequestInit) => {
				body ??= String(init?.body);
				return response();
			},
			{ preconnect: fetch.preconnect },
		),
	);
	await getProviderDefinition(provider)
		?.refreshToken?.({ access: "old", refresh: "rt_old", expires: 0 }, undefined, reason)
		.catch(() => undefined);
	if (body === undefined) throw new Error(`expected a ${provider} token request`);
	return body;
}

describe("openai-codex refresh_reason", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([
		["openai-codex", undefined, "proactive_expiry"],
		["openai-codex", "auth-recovery", "unauthorized_recovery"],
		["openai-codex-device", undefined, "proactive_expiry"],
		["openai-codex-device", "auth-recovery", "unauthorized_recovery"],
	] as const)("%s reports refresh reason %s as %s", async (provider, reason, expected) => {
		const tokens = { access_token: ACCESS, refresh_token: "rt_new", expires_in: 3600 };
		const form = new URLSearchParams(await refreshBody(provider, () => Response.json(tokens), reason));
		expect(form.get("grant_type")).toBe("refresh_token");
		expect(form.get("refresh_token")).toBe("rt_old");
		expect(form.get("refresh_reason")).toBe(expected);
	});

	it("leaves other providers' refresh bodies alone", async () => {
		const body = await refreshBody("anthropic", () => new Response("{}", { status: 500 }), "auth-recovery");
		expect(body).not.toContain("refresh_reason");
	});
});
