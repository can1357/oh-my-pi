import { expect, test } from "bun:test";
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT, UnsecuredJWT } from "jose";
import {
	AUTH_ISSUER,
	ChatGPTPendingVerificationError,
	exchangeAuthorizationCode,
	refreshOpenAIChatGPTToken,
	revokeChatGPTToken,
} from "../../../src/registry/oauth/openai-chatgpt-tokens";
import type { FetchImpl } from "../../../src/types";

const exchange = {
	clientId: "oaiapp_example",
	code: "code",
	verifier: "verifier",
	redirectUri: "http://127.0.0.1:1455/auth/callback",
	nonce: "login-nonce",
};
const scope = "openid resource.invoke chatgpt.tokens.use.direct";
const tokenUrl = `${AUTH_ISSUER}/api/accounts/oauth/token`;
const discoveryUrl = `${AUTH_ISSUER}/.well-known/openid-configuration`;
const keysUrl = `${AUTH_ISSUER}/keys`;
const revokeUrl = `${AUTH_ISSUER}/revoke`;
const foreignUrl = "https://untrusted.example.test/keys";
const discovery = { issuer: AUTH_ISSUER, jwks_uri: keysUrl, revocation_endpoint: revokeUrl };
const grant = { access_token: "access", refresh_token: "refresh", expires_in: 3600, scope, token_type: "Bearer" };
const stored = {
	access: "old access",
	refresh: "old refresh",
	expires: 0,
	clientId: exchange.clientId,
	issuer: AUTH_ISSUER,
	subject: "person",
	email: "person@example.test",
	scope,
	idToken: "old ID token",
};
const keys = await generateKeyPair("RS256");
const otherKeys = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
const claims = {
	iss: AUTH_ISSUER,
	aud: exchange.clientId,
	sub: "person",
	exp: Math.floor(Date.now() / 1000) + 3600,
	nonce: exchange.nonce,
	email: "person@example.test",
	email_verified: true,
};

function signed(overrides: JWTPayload = {}, key = keys.privateKey): Promise<string> {
	return new SignJWT({ ...claims, ...overrides })
		.setProtectedHeader({ alg: "RS256", kid: "test-key", jku: foreignUrl })
		.sign(key);
}

function network(token: () => Response, metadata = discovery) {
	const requests: Array<{ url: string; init?: RequestInit }> = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		requests.push({ url, init });
		if (url === tokenUrl) return token();
		if (url === discoveryUrl) return Response.json(metadata);
		if (url === keysUrl) return Response.json({ keys: [jwk] });
		throw new Error("Unexpected token network destination");
	};
	return { fetch, requests };
}

test("exchanges code with the exact OAuth form and uses only the discovered JWKS URL", async () => {
	const idToken = await signed();
	const { fetch, requests } = network(() => Response.json({ ...grant, id_token: idToken }));
	const before = Date.now();
	const result = await exchangeAuthorizationCode(exchange, { fetch });
	expect(result).toMatchObject({
		access: "access",
		refresh: "refresh",
		scope,
		idToken,
		issuer: AUTH_ISSUER,
		subject: "person",
		email: "person@example.test",
	});
	expect(result.expires).toBeGreaterThanOrEqual(before + 3_600_000);
	expect(result.expires).toBeLessThanOrEqual(Date.now() + 3_600_000);
	expect(requests.map(request => request.url)).toEqual([tokenUrl, discoveryUrl, keysUrl]);
	const init = requests[0]?.init;
	expect(init).toMatchObject({ method: "POST", redirect: "error" });
	expect(new Headers(init?.headers).get("content-type")).toBe("application/x-www-form-urlencoded");
	expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
		grant_type: "authorization_code",
		client_id: exchange.clientId,
		code: exchange.code,
		code_verifier: exchange.verifier,
		redirect_uri: exchange.redirectUri,
		resource: "https://api.openai.com/v1",
	});
});

test.each([
	["missing access token", { access_token: undefined }, "validation"],
	["missing refresh token", { refresh_token: undefined }, "validation"],
	["missing ID token", { id_token: undefined }, "validation"],
	["zero expiry", { expires_in: 0 }, "validation"],
	["wrong token type", { token_type: "DPoP" }, "validation"],
	["missing plan permission", { scope: "openid resource.invoke" }, "entitlement"],
	["missing invoke permission", { scope: "openid chatgpt.tokens.use.direct" }, "entitlement"],
	["missing scope", { scope: undefined }, "validation"],
] as const)("rejects %s before enabling a session", async (_name, overrides, kind) => {
	const config = network(() => Response.json({ ...grant, id_token: "unused", ...overrides }));
	await expect(exchangeAuthorizationCode(exchange, config)).rejects.toMatchObject({ kind });
	expect(config.requests.map(request => request.url)).toEqual([tokenUrl]);
});

test.each([
	["untrusted signature", () => signed({}, otherKeys.privateKey)],
	["wrong issuer", () => signed({ iss: "https://untrusted.example.test" })],
	["wrong audience", () => signed({ aud: "different-client" })],
	["multiple audiences without authorized party", () => signed({ aud: [exchange.clientId, "another"] })],
	["wrong authorized party", () => signed({ azp: "different-client" })],
	["expired ID token", () => signed({ exp: 1 })],
	["missing expiry", () => signed({ exp: undefined })],
	["wrong nonce", () => signed({ nonce: "different-attempt" })],
	["missing subject", () => signed({ sub: undefined })],
	["unsigned ID token", async () => new UnsecuredJWT(claims).encode()],
] as const)("rejects %s", async (_name, sign) => {
	const idToken = await sign();
	const config = network(() => Response.json({ ...grant, id_token: idToken }));
	await expect(exchangeAuthorizationCode(exchange, config)).rejects.toMatchObject({ kind: "validation" });
	expect(config.requests.map(request => request.url)).not.toContain(foreignUrl);
});

test("rejects a JWKS endpoint outside the trusted issuer", async () => {
	const config = network(() => Response.json({ ...grant, id_token: "unused" }), {
		...discovery,
		jwks_uri: foreignUrl,
	});
	await expect(exchangeAuthorizationCode(exchange, config)).rejects.toMatchObject({ kind: "discovery" });
	expect(config.requests.map(request => request.url)).toEqual([tokenUrl, discoveryUrl]);
});

test("refresh uses only the issued client, keeping omitted optional fields", async () => {
	const config = network(() => Response.json({ access_token: "replacement", expires_in: 600 }));
	const credential = await refreshOpenAIChatGPTToken(stored, config);
	expect(credential).toEqual({ ...stored, access: "replacement", expires: expect.any(Number) });
	expect(credential.expires).toBeGreaterThan(Date.now());
	expect(config.requests.map(request => request.url)).toEqual([discoveryUrl, tokenUrl]);
	expect(Object.fromEntries(new URLSearchParams(String(config.requests[1]?.init?.body)))).toEqual({
		grant_type: "refresh_token",
		client_id: stored.clientId,
		refresh_token: stored.refresh,
		resource: "https://api.openai.com/v1",
	});
});

test("does not spend the refresh token if OIDC discovery fails", async () => {
	const config = network(() => Response.json(grant), { ...discovery, jwks_uri: foreignUrl });
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({ kind: "discovery" });
	expect(config.requests.map(request => request.url)).toEqual([discoveryUrl]);
});

test("refresh accepts a signed replacement without an interactive nonce and rotates the refresh token", async () => {
	const idToken = await signed({ nonce: undefined, email: "new@example.test" });
	const config = network(() => Response.json({ ...grant, refresh_token: "rotated", id_token: idToken }));
	await expect(refreshOpenAIChatGPTToken(stored, config)).resolves.toMatchObject({
		clientId: stored.clientId,
		subject: stored.subject,
		issuer: stored.issuer,
		access: grant.access_token,
		refresh: "rotated",
		idToken,
		email: "new@example.test",
		scope,
	});
});

test("refresh rejects an ID token for a different authenticated subject", async () => {
	const idToken = await signed({ nonce: undefined, sub: "different person" });
	const config = network(() => Response.json({ ...grant, id_token: idToken }));
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({
		kind: "validation",
		definitive: true,
	});
});

test("removed plan permission requires reauthorization", async () => {
	const config = network(() => Response.json({ ...grant, scope: "openid resource.invoke" }));
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({
		kind: "entitlement",
		definitive: true,
	});
});

test("refresh requires reauthorization after invalid_grant", async () => {
	const config = network(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({
		kind: "token-refresh",
		code: "invalid_grant",
		definitive: true,
	});
});

test.each([429, 503])("marks HTTP %i transient without replaying a rotating token", async status => {
	const config = network(() => new Response("upstream temporarily unavailable", { status }));
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({
		kind: "polling",
		definitive: false,
		status,
	});
	expect(config.requests.map(request => request.url)).toEqual([discoveryUrl, tokenUrl]);
});

test("requires sign-in after losing a refresh response without replaying or exposing its error text", async () => {
	const config = network(() => {
		throw new Error("untrusted diagnostic with refresh token");
	});
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({
		kind: "token-refresh",
		definitive: true,
		message: "ChatGPT session could not be recovered after refresh. Sign in again.",
	});
	expect(config.requests.map(request => request.url)).toEqual([discoveryUrl, tokenUrl]);
});

test("requires sign-in when a successful refresh response cannot be read", async () => {
	const config = network(() => new Response("{"));
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({
		kind: "token-refresh",
		definitive: true,
		message: "ChatGPT session could not be recovered after refresh. Sign in again.",
	});
	expect(config.requests.map(request => request.url)).toEqual([discoveryUrl, tokenUrl]);
});

test.each([
	[
		"interrupted body",
		() => new Response(new ReadableStream({ start: controller => controller.error(new Error("read failed")) })),
	],
	["unreadable JSON", () => new Response("{")],
	["malformed JWKS", () => Response.json({ keys: "invalid" })],
] as const)("retains a rotated successor when a successful JWKS response has %s", async (_name, keyResponse) => {
	const idToken = await signed({ nonce: undefined });
	const requests: string[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		requests.push(url);
		expect(init?.redirect).toBe("error");
		if (url === discoveryUrl) return Response.json(discovery);
		if (url === tokenUrl) return Response.json({ ...grant, refresh_token: "rotated", id_token: idToken });
		if (url === keysUrl) return keyResponse();
		throw new Error("Unexpected endpoint");
	};
	const before = Date.now();
	let failure: unknown;
	try {
		await refreshOpenAIChatGPTToken(stored, { fetch });
	} catch (error) {
		failure = error;
	}
	expect(failure).toBeInstanceOf(ChatGPTPendingVerificationError);
	if (!(failure instanceof ChatGPTPendingVerificationError)) throw new Error("Expected pending verification");
	expect(failure).toMatchObject({ kind: "polling", definitive: false });
	expect(failure.credential.pendingChatGPTVerification?.receivedAt).toBeGreaterThanOrEqual(before);
	expect(failure.credential).toMatchObject({
		refresh: "rotated",
		expires: 0,
		pendingChatGPTVerification: { access: grant.access_token, idToken, receivedAt: expect.any(Number) },
	});
	expect(requests).toEqual([discoveryUrl, tokenUrl, keysUrl]);
});

test("verifies a pending ID token at receipt and refreshes its expired access with the rotated token", async () => {
	const now = Date.now();
	const idToken = await signed({ nonce: undefined, exp: Math.floor(now / 1000) - 60 });
	const config = network(() => Response.json({ ...grant, access_token: "fresh", refresh_token: "next" }));
	const credential = await refreshOpenAIChatGPTToken(
		{
			...stored,
			refresh: "rotated",
			pendingChatGPTVerification: {
				access: "expired successor",
				expires: now - 1000,
				idToken,
				receivedAt: now - 120_000,
			},
		},
		config,
	);
	expect(credential).toMatchObject({ access: "fresh", refresh: "next", idToken });
	expect(credential.pendingChatGPTVerification).toBeUndefined();
	expect(credential).not.toHaveProperty("receivedAt");
	expect(config.requests.map(request => request.url)).toEqual([discoveryUrl, keysUrl, tokenUrl]);
	expect(new URLSearchParams(String(config.requests[2]?.init?.body)).get("refresh_token")).toBe("rotated");
});

test.each([
	["invalid signature", () => signed({ nonce: undefined }, otherKeys.privateKey)],
	["wrong audience", () => signed({ nonce: undefined, aud: "different-client" })],
	["expired at receipt", () => signed({ nonce: undefined, exp: Math.floor(Date.now() / 1000) - 120 })],
] as const)("pending refresh rejects %s definitively", async (_name, sign) => {
	const idToken = await sign();
	const config = network(() => {
		throw new Error("Refresh should not be called");
	});
	await expect(
		refreshOpenAIChatGPTToken(
			{
				...stored,
				refresh: "rotated",
				pendingChatGPTVerification: {
					access: "pending",
					expires: Date.now() + 60_000,
					idToken,
					receivedAt: Date.now() - 60_000,
				},
			},
			config,
		),
	).rejects.toMatchObject({ kind: "validation", definitive: true });
	expect(config.requests.map(request => request.url)).toEqual([discoveryUrl, keysUrl]);
});

test("legacy pending successors without a receipt time use the current time for validation", async () => {
	const idToken = await signed({ nonce: undefined, exp: Math.floor(Date.now() / 1000) - 60 });
	const config = network(() => {
		throw new Error("Refresh should not be called");
	});
	await expect(
		refreshOpenAIChatGPTToken(
			{
				...stored,
				refresh: "rotated",
				pendingChatGPTVerification: { access: "pending", expires: Date.now() + 60_000, idToken },
			},
			config,
		),
	).rejects.toMatchObject({ kind: "validation", definitive: true });
	expect(config.requests.map(request => request.url)).toEqual([discoveryUrl, keysUrl]);
});

test.each([200, 503])(
	"retries revocation on 503, accepting empty 200 and failing after a third 503",
	async finalStatus => {
		const forms: URLSearchParams[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === discoveryUrl) return Response.json(discovery);
			if (url !== revokeUrl) throw new Error("Unexpected revocation endpoint");
			forms.push(new URLSearchParams(String(init?.body)));
			return new Response(null, { status: forms.length < 3 ? 503 : finalStatus });
		};
		if (finalStatus === 200) await revokeChatGPTToken(stored, { fetch });
		else
			await expect(revokeChatGPTToken(stored, { fetch })).rejects.toMatchObject({
				kind: "http",
				status: finalStatus,
			});
		expect(forms.map(form => Object.fromEntries(form))).toEqual(
			Array.from({ length: 3 }, () => ({
				token: stored.refresh,
				token_type_hint: "refresh_token",
				client_id: stored.clientId,
			})),
		);
	},
);
