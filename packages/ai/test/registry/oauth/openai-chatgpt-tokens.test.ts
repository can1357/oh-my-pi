import { expect, test } from "bun:test";
import { decodeJwtPayload } from "../../../src/registry/jwt";
import {
	AUTH_ISSUER,
	exchangeAuthorizationCode,
	refreshOpenAIChatGPTToken,
	revokeChatGPTToken,
} from "../../../src/registry/oauth/openai-chatgpt-tokens";
import type { FetchImpl } from "../../../src/types";
import { fixtureJwk, signedToken } from "./chatgpt-signing-fixture";

const exchange = {
	clientId: "oaiapp_example",
	code: "code",
	verifier: "verifier",
	redirectUri: "http://127.0.0.1:1455/auth/callback",
	nonce: "login-nonce",
};
const scope = "openid resource.invoke chatgpt.tokens.use.direct";
const tokenUrl = `${AUTH_ISSUER}/api/accounts/oauth/token`;
const jwksUrl = `${AUTH_ISSUER}/.well-known/jwks.json`;
const discoveryUrl = `${AUTH_ISSUER}/.well-known/openid-configuration`;
const revokeUrl = `${AUTH_ISSUER}/revoke`;
const grant = { access_token: "access", refresh_token: "refresh", expires_in: 3600, scope, token_type: "Bearer" };
const claims = {
	iss: AUTH_ISSUER,
	aud: exchange.clientId,
	sub: "person",
	exp: Math.floor(Date.now() / 1000) + 3600,
	nonce: exchange.nonce,
	email: "person@example.test",
	email_verified: true,
};
function token(overrides: Record<string, unknown> = {}): string {
	return signedToken({ ...claims, ...overrides });
}
const stored = {
	access: "old access",
	refresh: "old refresh",
	expires: 0,
	clientId: exchange.clientId,
	issuer: AUTH_ISSUER,
	subject: "person",
	email: "person@example.test",
	scope,
	idToken: token(),
};
function network(response: () => Response) {
	const requests: Array<{ url: string; init?: RequestInit }> = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		requests.push({ url, init });
		if (url === tokenUrl) return response();
		if (url === jwksUrl) return Response.json({ keys: [fixtureJwk] });
		throw new Error("Unexpected endpoint");
	};
	return { fetch, requests };
}

test("exchanges at the fixed token endpoint and verifies against fixed JWKS with redirects disabled", async () => {
	const idToken = token();
	const config = network(() => Response.json({ ...grant, id_token: idToken }));
	const result = await exchangeAuthorizationCode(exchange, config);
	expect(result).toMatchObject({
		access: "access",
		refresh: "refresh",
		scope,
		idToken,
		issuer: AUTH_ISSUER,
		subject: "person",
		email: "person@example.test",
	});
	expect(config.requests.map(r => r.url)).toEqual([tokenUrl, jwksUrl]);
	expect(config.requests[1]?.init).toMatchObject({ redirect: "error" });
	expect(config.requests[0]?.init).toMatchObject({ method: "POST", redirect: "error" });
	expect(Object.fromEntries(new URLSearchParams(String(config.requests[0]?.init?.body)))).toEqual({
		grant_type: "authorization_code",
		client_id: exchange.clientId,
		code: exchange.code,
		code_verifier: exchange.verifier,
		redirect_uri: exchange.redirectUri,
		resource: "https://api.openai.com/v1",
	});
});

test.each([
	["missing access", { access_token: undefined }, "validation"],
	["missing refresh", { refresh_token: undefined }, "validation"],
	["missing ID token", { id_token: undefined }, "validation"],
	["zero expiry", { expires_in: 0 }, "validation"],
	["wrong token type", { token_type: "DPoP" }, "validation"],
	["missing plan permission", { scope: "openid resource.invoke" }, "entitlement"],
	["missing invoke permission", { scope: "openid chatgpt.tokens.use.direct" }, "entitlement"],
] as const)("rejects %s", async (_name, overrides, kind) => {
	const config = network(() => Response.json({ ...grant, id_token: token(), ...overrides }));
	await expect(exchangeAuthorizationCode(exchange, config)).rejects.toMatchObject({ kind });
});

test.each([
	["issuer", { iss: "https://untrusted.example" }],
	["audience", { aud: "other" }],
	["untrusted additional audience", { aud: [exchange.clientId, "other"], azp: exchange.clientId }],
	["authorized party", { azp: "other" }],
	["expired", { exp: 1 }],
	["missing expiry", { exp: undefined }],
	["not yet valid", { nbf: Math.floor(Date.now() / 1000) + 3600 }],
	["nonce", { nonce: "wrong" }],
	["subject", { sub: "" }],
] as const)("rejects invalid %s", async (_name, overrides) => {
	const config = network(() => Response.json({ ...grant, id_token: token(overrides) }));
	await expect(exchangeAuthorizationCode(exchange, config)).rejects.toMatchObject({ kind: "validation" });
	expect(config.requests.map(r => r.url)).toEqual([tokenUrl]);
});

test.each([
	["missing header", `.${token().split(".")[1]}.signature`],
	["missing signature", `${token().split(".").slice(0, 2).join(".")}.`],
	["invalid header alphabet", `!.${token().split(".")[1]}.signature`],
	["invalid signature alphabet", `${token().split(".").slice(0, 2).join(".")}.!`],
	["invalid payload alphabet", `${token().split(".")[0]}.${token().split(".")[1]}!.signature`],
	["noncanonical payload", `${token().split(".")[0]}.e31.signature`],
	["array payload", `${token().split(".")[0]}.${Buffer.from("[]").toString("base64url")}.signature`],
	["invalid UTF-8", `${token().split(".")[0]}.${Buffer.from([0xff]).toString("base64url")}.signature`],
] as const)("rejects malformed ID token: %s", async (_name, idToken) => {
	const config = network(() => Response.json({ ...grant, id_token: idToken }));
	await expect(exchangeAuthorizationCode(exchange, config)).rejects.toMatchObject({ kind: "validation" });
});

test("strict JWT decoding rejects noncanonical encodings while legacy decoding remains permissive", () => {
	expect(decodeJwtPayload(".e31.")).toEqual({});
	expect(decodeJwtPayload("header.e31.signature", true)).toBeNull();
	expect(Array.isArray(decodeJwtPayload("header.W10.signature"))).toBe(true);
	expect(decodeJwtPayload("header.W10.signature", true)).toBeNull();
});

test("does not use unverified email", async () => {
	const config = network(() => Response.json({ ...grant, id_token: token({ email_verified: false }) }));
	expect((await exchangeAuthorizationCode(exchange, config)).email).toBeUndefined();
});

test("rejects a forged signature even when claims are valid", async () => {
	const valid = token().split(".");
	const forged = `${valid[0]}.${valid[1]}.${Buffer.alloc(256).toString("base64url")}`;
	const config = network(() => Response.json({ ...grant, id_token: forged }));
	await expect(exchangeAuthorizationCode(exchange, config)).rejects.toMatchObject({ kind: "validation" });
	expect(config.requests.map(r => r.url)).toEqual([tokenUrl, jwksUrl]);
});

test.each([
	["wrong algorithm", { alg: "HS256" }],
	["missing key ID", { kid: undefined }],
	["remote key URL", { jku: "https://attacker.example/keys" }],
	["embedded key", { jwk: fixtureJwk }],
	["critical extensions", { crit: ["example"] }],
] as const)("rejects %s without fetching keys", async (_name, header) => {
	const config = network(() => Response.json({ ...grant, id_token: signedToken(claims, header) }));
	await expect(exchangeAuthorizationCode(exchange, config)).rejects.toMatchObject({ kind: "validation" });
	expect(config.requests.map(r => r.url)).toEqual([tokenUrl]);
});

test.each([
	["missing key", []],
	["unknown key ID", [{ ...fixtureJwk, kid: "other" }]],
	["duplicate key", [fixtureJwk, fixtureJwk]],
	["wrong algorithm", [{ ...fixtureJwk, alg: "RS512" }]],
	["private key", [{ ...fixtureJwk, d: "private" }]],
] as const)("rejects %s in JWKS", async (_name, keys) => {
	const fetch: FetchImpl = async input => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === tokenUrl) return Response.json({ ...grant, id_token: token() });
		if (url === jwksUrl) return Response.json({ keys });
		throw new Error("Unexpected endpoint");
	};
	await expect(exchangeAuthorizationCode(exchange, { fetch })).rejects.toMatchObject({ kind: "validation" });
});

test("rejects unavailable JWKS without exposing network diagnostics", async () => {
	const fetch: FetchImpl = async input => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === tokenUrl) return Response.json({ ...grant, id_token: token() });
		throw new Error("secret diagnostic");
	};
	await expect(exchangeAuthorizationCode(exchange, { fetch })).rejects.toMatchObject({
		message: "OpenAI OAuth request failed.",
	});
});

test("refresh rotates the grant without discovery and preserves the original nonce through nonce-less tokens", async () => {
	const config = network(() =>
		Response.json({
			...grant,
			refresh_token: "rotated",
			id_token: token({ nonce: undefined, email: "new@example.test" }),
		}),
	);
	const first = await refreshOpenAIChatGPTToken(stored, config);
	expect(first).toMatchObject({ refresh: "rotated", idToken: stored.idToken, email: stored.email });
	const next = network(() =>
		Response.json({ ...grant, refresh_token: "next", id_token: token({ email: "attacker@example.test" }) }),
	);
	expect(await refreshOpenAIChatGPTToken(first, next)).toMatchObject({
		refresh: "next",
		subject: stored.subject,
		idToken: stored.idToken,
		email: stored.email,
	});
	expect(next.requests.map(r => r.url)).toEqual([tokenUrl]);
	expect(config.requests.map(r => r.url)).toEqual([tokenUrl]);
	expect(new URLSearchParams(String(config.requests[0]?.init?.body)).get("refresh_token")).toBe(stored.refresh);
});

test.each([
	["issuer", { iss: "https://untrusted.example" }],
	["audience", { aud: "other" }],
	["subject", { sub: "other" }],
	["nonce", { nonce: "wrong" }],
] as const)("refresh rejects changed %s definitively", async (_name, overrides) => {
	const config = network(() => Response.json({ ...grant, id_token: token(overrides) }));
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({
		kind: "validation",
		definitive: true,
	});
});

test("refresh keeps omitted fields and tolerates released-looking stored ID tokens", async () => {
	const old = { ...stored, idToken: "legacy-token" };
	const config = network(() =>
		Response.json({ access_token: "replacement", expires_in: 600, id_token: token({ nonce: undefined }) }),
	);
	expect(await refreshOpenAIChatGPTToken(old, config)).toMatchObject({
		access: "replacement",
		refresh: old.refresh,
		idToken: old.idToken,
		subject: old.subject,
	});
});

test("invalid_grant is definitive", async () => {
	const config = network(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({
		kind: "token-refresh",
		code: "invalid_grant",
		definitive: true,
	});
});
test("interrupted refresh response bodies are transient", async () => {
	const config = network(
		() => new Response(new ReadableStream({ start: controller => controller.error(new Error("connection lost")) })),
	);
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({ definitive: false });
});

test("aborting refresh does not mark the grant definitively invalid", async () => {
	const controller = new AbortController();
	controller.abort();
	const config = network(() => {
		throw new Error("aborted");
	});
	await expect(refreshOpenAIChatGPTToken(stored, { ...config, signal: controller.signal })).rejects.toMatchObject({
		name: "LoginCancelledError",
	});
});

test.each([429, 503])("HTTP %i is transient", async status => {
	const config = network(() => new Response("unavailable", { status }));
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({ definitive: false, status });
	expect(config.requests).toHaveLength(1);
});

test("transport failures are transient without exposing diagnostics", async () => {
	const config = network(() => {
		throw new Error("secret diagnostic");
	});
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({
		definitive: false,
		message: "OpenAI OAuth request failed.",
	});
	expect(config.requests).toHaveLength(1);
});

test("malformed successful rotation is definitive", async () => {
	const config = network(() => new Response("{"));
	await expect(refreshOpenAIChatGPTToken(stored, config)).rejects.toMatchObject({ definitive: true });
});

test.each([200, 503])("revocation retries transient failures and respects final status %i", async finalStatus => {
	const forms: URLSearchParams[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === discoveryUrl) return Response.json({ issuer: AUTH_ISSUER, revocation_endpoint: revokeUrl });
		if (url !== revokeUrl) throw new Error("Unexpected endpoint");
		forms.push(new URLSearchParams(String(init?.body)));
		return new Response(null, { status: forms.length < 3 ? 503 : finalStatus });
	};
	if (finalStatus === 200) await revokeChatGPTToken(stored, { fetch });
	else
		await expect(revokeChatGPTToken(stored, { fetch })).rejects.toMatchObject({ kind: "http", status: finalStatus });
	expect(forms.map(form => Object.fromEntries(form))).toEqual(
		Array.from({ length: 3 }, () => ({
			token: stored.refresh,
			token_type_hint: "refresh_token",
			client_id: stored.clientId,
		})),
	);
});
