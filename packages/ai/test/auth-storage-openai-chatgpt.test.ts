import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { AuthStorage } from "../src/auth-storage";
import { ProviderHttpError } from "../src/error";
import type { FetchImpl } from "../src/types";
import { diskAuthFixture } from "./helpers/uai1";

const provider = "openai-chatgpt";
const issuer = "https://auth.openai.com";
const keys = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "siwc", alg: "RS256", use: "sig" };
const realFetch = globalThis.fetch;
const fixture = diskAuthFixture();
let appDir: TempDir;
let originalAgentDir: string;

beforeEach(() => {
	originalAgentDir = getAgentDir();
	appDir = TempDir.createSync();
	setAgentDir(appDir.path());
});
afterEach(() => {
	vi.restoreAllMocks();
	setAgentDir(originalAgentDir);
	appDir.removeSync();
});

function mockOpenAI(options: { revocationStatus?: number; refreshStatus?: number; expiresIn?: number } = {}) {
	const refreshForms: URLSearchParams[] = [];
	const revocationForms: URLSearchParams[] = [];
	let nonce: string | null;
	const fetch: FetchImpl = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === `${issuer}/.well-known/openid-configuration`) {
			return Response.json({ issuer, jwks_uri: `${issuer}/keys`, revocation_endpoint: `${issuer}/revoke` });
		}
		if (url === `${issuer}/keys`) return Response.json({ keys: [jwk] });
		if (url === `${issuer}/revoke`) {
			revocationForms.push(new URLSearchParams(String(init?.body)));
			return new Response(null, { status: options.revocationStatus ?? 200 });
		}
		if (url !== `${issuer}/api/accounts/oauth/token`) throw new Error("Unexpected OpenAI request destination");
		const form = new URLSearchParams(String(init?.body));
		const client = form.get("client_id")!;
		if (form.get("grant_type") === "refresh_token") {
			refreshForms.push(form);
			if (options.refreshStatus === 400) return Response.json({ error: "invalid_grant" }, { status: 400 });
			return Response.json({
				access_token: `${client}-replacement`,
				refresh_token: `${client}-rotated`,
				expires_in: 3600,
			});
		}
		const idToken = await new SignJWT({ nonce, email: "person@example.test", email_verified: true })
			.setProtectedHeader({ alg: "RS256", kid: jwk.kid })
			.setIssuer(issuer)
			.setSubject("same-account")
			.setAudience(client)
			.setExpirationTime("1h")
			.sign(keys.privateKey);
		return Response.json({
			access_token: `${client}-access`,
			refresh_token: `${client}-refresh`,
			id_token: idToken,
			token_type: "Bearer",
			expires_in: options.expiresIn ?? 3600,
			scope: "openid resource.invoke chatgpt.tokens.use.direct",
		});
	};
	return {
		fetch,
		refreshForms,
		revocationForms,
		setNonce: (value: string | null) => {
			nonce = value;
		},
	};
}

type OpenAIMock = {
	fetch: FetchImpl;
	setNonce(value: string | null): void;
};

async function signIn(auth: AuthStorage, openAI: OpenAIMock, client: string, selection = "1"): Promise<URL> {
	let authorization: URL | undefined;
	let browser: Promise<Response> | undefined;
	const identity = await auth.oauth.login(provider, {
		fetch: openAI.fetch,
		onPrompt: async () => selection,
		onAuth(info) {
			browser = (async () => {
				const url = new URL(info.url);
				if (url.protocol === "http:") {
					const launch = await realFetch(url, { redirect: "manual" });
					authorization = new URL(launch.headers.get("location")!);
				} else {
					authorization = url;
				}
				openAI.setNonce(authorization.searchParams.get("nonce"));
				const callback = new URL(authorization.searchParams.get("redirect_uri")!);
				callback.search = new URLSearchParams({
					state: authorization.searchParams.get("state")!,
					code: "code",
					client_id: client,
				}).toString();
				return realFetch(callback);
			})();
			void browser.catch(() => {});
		},
	});
	expect(identity).toMatchObject({ type: "oauth", email: "person@example.test" });
	expect(await browser).toHaveProperty("status", 200);
	return authorization!;
}

it("native login selects exactly one stored registration and never falls back after logout", async () => {
	expect(getProviderDefinition(provider)?.name).toBe("OpenAI (ChatGPT subscription)");
	expect(getOAuthProviders().some(entry => entry.id === provider)).toBe(true);
	const openAI = mockOpenAI({ revocationStatus: 503 });
	const { auth, store } = fixture;
	const first = await signIn(auth, openAI, "oaiapp_first");
	const second = await signIn(auth, openAI, "oaiapp_second", "2");
	expect(first.searchParams.get("ext_agent_host_id")).toBe(second.searchParams.get("ext_agent_host_id"));
	const accounts = auth.oauth.accounts(provider, "session");
	expect(accounts.map(account => account.active)).toEqual([false, true]);
	const id = accounts[1]!.credentialId;
	const session = "session";
	expect(await auth.keys.getWithCredential(provider, session)).toMatchObject({
		apiKey: "oaiapp_second-access",
		credentialId: id,
	});
	expect(await auth.keys.peek(provider)).toBe("oaiapp_second-access");

	const quota = new ProviderHttpError("ChatGPT usage limit reached", 429);
	expect(await auth.limits.rotate(provider, session, { credentialId: id, error: quota })).toMatchObject({
		switched: false,
	});

	vi.spyOn(globalThis, "fetch").mockImplementation(openAI.fetch as typeof globalThis.fetch);
	const refreshed = await auth.oauth.accessById(provider, id, { forceRefresh: true });
	expect(refreshed).toMatchObject({ ok: true, accessToken: "oaiapp_second-replacement", credentialId: id });
	expect(openAI.refreshForms.map(form => Object.fromEntries(form))).toEqual([
		{
			grant_type: "refresh_token",
			client_id: "oaiapp_second",
			refresh_token: "oaiapp_second-refresh",
			resource: "https://api.openai.com/v1",
		},
	]);
	expect(store.listAuthCredentials(provider).find(row => row.id === id)?.credential).toMatchObject({
		clientId: "oaiapp_second",
		issuer,
		subject: "same-account",
		idToken: expect.any(String),
		refresh: "oaiapp_second-rotated",
	});

	const logout = await auth.oauth.signOut(provider, id);
	expect(logout).toMatchObject({
		removed: true,
		signOutError: expect.stringContaining("remote revocation could not be confirmed"),
	});
	expect(openAI.revocationForms.map(form => Object.fromEntries(form))).toEqual(
		Array.from({ length: 3 }, () => ({
			client_id: "oaiapp_second",
			token: "oaiapp_second-rotated",
			token_type_hint: "refresh_token",
		})),
	);
	expect(store.listAuthCredentials(provider).map(row => row.id)).toEqual([accounts[0]!.credentialId]);
	expect(await store.listDisabledCredentials(provider)).toEqual([]);
	auth.keys.setRuntime(provider, "metered-api-key");
	expect(await auth.keys.peek(provider)).toBeUndefined();
	await expect(auth.keys.getWithCredential(provider, session)).rejects.toThrow(
		"No usable ChatGPT subscription session",
	);
	const retained = await signIn(auth, openAI, "oaiapp_second", "2");
	expect(retained.searchParams.get("client_id")).toBe("oaiapp_second");
	expect(retained.searchParams.has("id_token_hint")).toBe(false);
	expect(await auth.keys.peek(provider)).toBe("oaiapp_second-access");
});

it("does not retry a rejected bearer with a newly selected registration", async () => {
	const { auth } = fixture;
	const openAI = mockOpenAI();
	await signIn(auth, openAI, "oaiapp_first");
	const initial = await auth.keys.getWithCredential(provider, "session");
	await signIn(auth, openAI, "oaiapp_second", "2");
	await expect(
		auth.keys.getWithCredential(provider, "session", {
			forceRefresh: true,
			rejectedAccessToken: initial!.oauthAccess,
		}),
	).rejects.toThrow("no longer selected");
	expect(openAI.refreshForms).toEqual([]);
	const reauth = await signIn(auth, openAI, "oaiapp_first");
	expect(reauth.searchParams.has("id_token_hint")).toBe(true);
});

it("serializes renewal for concurrent requests to the selected registration", async () => {
	const { auth } = fixture;
	const openAI = mockOpenAI({ expiresIn: 1 });
	await signIn(auth, openAI, "oaiapp_concurrent");
	vi.spyOn(globalThis, "fetch").mockImplementation(openAI.fetch as typeof globalThis.fetch);
	const results = await Promise.all([
		auth.keys.getWithCredential(provider, "first-session"),
		auth.keys.getWithCredential(provider, "second-session"),
	]);
	expect(results.map(result => result?.apiKey)).toEqual([
		"oaiapp_concurrent-replacement",
		"oaiapp_concurrent-replacement",
	]);
	expect(openAI.refreshForms.map(form => form.get("client_id"))).toEqual(["oaiapp_concurrent"]);
});

it("erases a definitively rejected grant instead of leaving a credential that logout cannot reach", async () => {
	const { auth, dbPath } = fixture;
	const openAI = mockOpenAI({ refreshStatus: 400, expiresIn: 1 });
	await signIn(auth, openAI, "oaiapp_expired");
	vi.spyOn(globalThis, "fetch").mockImplementation(openAI.fetch as typeof globalThis.fetch);
	await expect(auth.keys.getWithCredential(provider, "session")).rejects.toThrow(
		"No usable ChatGPT subscription session",
	);
	expect(openAI.refreshForms.map(form => form.get("client_id"))).toEqual(["oaiapp_expired"]);
	using db = new Database(dbPath, { readonly: true });
	expect(db.query("SELECT id FROM auth_credentials WHERE provider = ?").all(provider)).toEqual([]);

	const reauth = await signIn(auth, openAI, "oaiapp_expired");
	expect(reauth.searchParams.get("client_id")).toBe("oaiapp_expired");
	expect(reauth.searchParams.has("id_token_hint")).toBe(false);
});
