import { expect, it } from "bun:test";
import {
	ExchangePKCEAuthorizationCodeRequestSchema,
	ExchangePKCEAuthorizationCodeResponseSchema,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { exchangeWindsurfCode, loginDevinWindsurfHook } from "@oh-my-pi/pi-ai/registry/oauth/devin-windsurf";
import { captureFetch } from "./helpers/uai9";

const EXCHANGE_URL =
	"https://server.codeium.com/exa.seat_management_pb.SeatManagementService/ExchangePKCEAuthorizationCode";

function exchangeBody(apiKey: string): Uint8Array<ArrayBuffer> {
	const response = create(ExchangePKCEAuthorizationCodeResponseSchema, { apiKey });
	return toBinary(ExchangePKCEAuthorizationCodeResponseSchema, response);
}

it("binds the Windsurf authorize PKCE challenge to the exchange verifier and returns a raw key", async () => {
	let authorize: URL | undefined;
	const probe = captureFetch(() => new Response(exchangeBody("gsk-ws-01-synthetic")));
	expect(
		await loginDevinWindsurfHook({
			fetch: probe.fetch,
			onAuth(info) {
				authorize = new URL(info.url);
				const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "");
				callback.searchParams.set("code", "auth-code");
				callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
				void fetch(callback).catch(() => {});
			},
		}),
	).toBe("sk-ws-01-synthetic");
	expect(authorize?.origin + (authorize?.pathname ?? "")).toBe("https://windsurf.com/editor/signin");
	expect(authorize?.searchParams.get("code_challenge_method")).toBe("S256");
	expect(probe.requests).toHaveLength(1);
	const { url, headers, body } = probe.requests[0];
	expect(url).toBe(EXCHANGE_URL);
	expect(headers.get("content-type")).toBe("application/proto");
	if (!(body instanceof Uint8Array)) throw new Error("Expected a protobuf body");
	const sent = fromBinary(ExchangePKCEAuthorizationCodeRequestSchema, body);
	expect(sent.authorizationCode).toBe("auth-code");
	const challenge = new Bun.CryptoHasher("sha256").update(sent.codeVerifier).digest("base64url");
	expect(authorize?.searchParams.get("code_challenge")).toBe(challenge);
});

it("keeps raw Windsurf keys and ignores unknown varint fields", async () => {
	const key = "sk-ws-01-raw";
	// Field 9 as a varint was rejected by the old hand-rolled decoder.
	const body = Uint8Array.from([...exchangeBody(key), 0x48, 0x01]);
	expect(await exchangeWindsurfCode("code", "verifier", { fetch: async () => new Response(body) })).toBe(key);
});

it.each([
	[200, /returned no API key/],
	[401, /exchange failed: 401 .*unauthenticated/],
] as const)("surfaces Windsurf exchange failure for HTTP %s", async (status, error) => {
	const body = status === 200 ? exchangeBody("") : '{"code":"unauthenticated"}';
	await expect(
		exchangeWindsurfCode("code", "verifier", { fetch: async () => new Response(body, { status }) }),
	).rejects.toThrow(error);
});
