import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { OAuthSignOutResult } from "../src/auth/types";
import { AuthStorage, SqliteAuthCredentialStore } from "../src/auth-storage";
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

function mockOpenAI(
	options: {
		revocationStatus?: number;
		refreshStatus?: number;
		expiresIn?: number;
		refreshExpiresIn?: number;
	} = {},
) {
	let refreshIdToken: string | undefined;
	let keysUnavailable = false;
	const refreshForms: URLSearchParams[] = [];
	const revocationForms: URLSearchParams[] = [];
	let nonce: string | null;
	const fetch: FetchImpl = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === `${issuer}/.well-known/openid-configuration`) {
			return Response.json({ issuer, jwks_uri: `${issuer}/keys`, revocation_endpoint: `${issuer}/revoke` });
		}
		if (url === `${issuer}/keys`) {
			return keysUnavailable ? new Response(null, { status: 503 }) : Response.json({ keys: [jwk] });
		}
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
				expires_in: options.refreshExpiresIn ?? 3600,
				id_token: refreshIdToken,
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
		failRefreshVerification: async (client: string) => {
			refreshIdToken = await new SignJWT({})
				.setProtectedHeader({ alg: "RS256", kid: jwk.kid })
				.setIssuer(issuer)
				.setSubject("same-account")
				.setAudience(client)
				.setExpirationTime("1h")
				.sign(keys.privateKey);
			keysUnavailable = true;
		},
		restoreKeys: () => {
			keysUnavailable = false;
		},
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

it("does not replay the predecessor after a malformed successful rotation", async () => {
	const { auth, store } = fixture;
	const openAI = mockOpenAI({ refreshExpiresIn: 0 });
	const client = "oaiapp_malformed";
	await signIn(auth, openAI, client);
	const id = auth.oauth.accounts(provider)[0]!.credentialId;
	vi.spyOn(globalThis, "fetch").mockImplementation(openAI.fetch as typeof globalThis.fetch);

	expect(await auth.oauth.accessById(provider, id, { forceRefresh: true })).toMatchObject({ ok: false });
	expect(await auth.oauth.accessById(provider, id, { forceRefresh: true })).toBeUndefined();
	expect(openAI.refreshForms.map(form => form.get("refresh_token"))).toEqual([`${client}-refresh`]);
	expect(store.listAuthCredentials(provider)).toEqual([]);
});

it("recovers a rotated grant after reopening the store without replaying the consumed token", async () => {
	const { auth, dbPath, store } = fixture;
	const openAI = mockOpenAI();
	const client = "oaiapp_recovery";
	await signIn(auth, openAI, client);
	const id = auth.oauth.accounts(provider)[0]!.credentialId;
	await openAI.failRefreshVerification(client);
	vi.spyOn(globalThis, "fetch").mockImplementation(openAI.fetch as typeof globalThis.fetch);

	const force = { forceRefresh: true };
	expect(await auth.oauth.accessById(provider, id, force)).toMatchObject({
		ok: false,
		error: expect.stringContaining("verification"),
	});
	expect(store.listAuthCredentials(provider)[0]?.credential).toMatchObject({
		access: `${client}-access`,
		refresh: `${client}-rotated`,
		expires: 0,
	});

	const reopened = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
	try {
		await reopened.credentials.reload();
		expect(await reopened.oauth.accessById(provider, id)).toMatchObject({ ok: false });
		expect(openAI.refreshForms.map(form => form.get("refresh_token"))).toEqual([`${client}-refresh`]);
		openAI.restoreKeys();
		expect(await reopened.oauth.accessById(provider, id, force)).toMatchObject({
			ok: true,
			accessToken: `${client}-replacement`,
		});
		expect(store.listAuthCredentials(provider)[0]?.credential).not.toHaveProperty("pendingChatGPTVerification");
		expect(openAI.refreshForms.map(form => form.get("refresh_token"))).toEqual([`${client}-refresh`]);
	} finally {
		reopened.close();
	}
});

it("only returns or refreshes the selected ChatGPT registration through exact access", async () => {
	const { auth } = fixture;
	const openAI = mockOpenAI({ expiresIn: 1 });
	await signIn(auth, openAI, "oaiapp_first");
	await signIn(auth, openAI, "oaiapp_second", "2");
	const [first, second] = auth.oauth.accounts(provider);
	vi.spyOn(globalThis, "fetch").mockImplementation(openAI.fetch as typeof globalThis.fetch);

	expect(await auth.oauth.accessById(provider, first!.credentialId, { forceRefresh: true })).toBeUndefined();
	expect(openAI.refreshForms).toEqual([]);
	expect(await auth.oauth.accessAll(provider)).toEqual([
		expect.objectContaining({
			ok: true,
			credentialId: second!.credentialId,
			accessToken: "oaiapp_second-replacement",
		}),
	]);
	expect(openAI.refreshForms.map(form => form.get("client_id"))).toEqual(["oaiapp_second"]);

	await auth.oauth.signOut(provider, second!.credentialId);
	expect(await auth.oauth.accessAll(provider, { forceRefresh: true })).toEqual([]);
	expect(await auth.oauth.accessById(provider, first!.credentialId)).toBeUndefined();
	expect(openAI.refreshForms.map(form => form.get("client_id"))).toEqual(["oaiapp_second"]);
});

it("keeps a same-registration reconnect made while the old ChatGPT grant is being revoked", async () => {
	const { auth, dbPath, store } = fixture;
	const openAI = mockOpenAI();
	const client = "oaiapp_reconnect";
	await signIn(auth, openAI, client);
	const id = auth.oauth.accounts(provider)[0]!.credentialId;
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
		if (String(input) === `${issuer}/revoke`) {
			entered.resolve();
			await release.promise;
		}
		return openAI.fetch(input, init);
	}) as typeof globalThis.fetch);
	await auth.oauth.accessById(provider, id, { forceRefresh: true });

	const logout = auth.oauth.signOut(provider, id);
	const reopened = await SqliteAuthCredentialStore.open(dbPath);
	const reconnect = new AuthStorage(reopened);
	try {
		await Promise.race([
			entered.promise,
			logout.then(() => {
				throw new Error("Logout finished without reaching revocation");
			}),
		]);
		expect(store.listAuthCredentials(provider)).toEqual([]);
		const authorization = await signIn(reconnect, openAI, client);
		expect(authorization.searchParams.get("client_id")).toBe(client);
	} finally {
		release.resolve();
		reconnect.close();
		await logout;
	}
	expect(await logout).toEqual({ removed: true });
	expect(openAI.revocationForms.map(form => form.get("token"))).toEqual([`${client}-rotated`]);
	expect(await auth.keys.peek(provider)).toBe(`${client}-access`);
});

it("waits for a peer refresh to save the current grant before revoking it", async () => {
	const { auth, dbPath, store } = fixture;
	const openAI = mockOpenAI();
	const client = "oaiapp_logout_refresh";
	await signIn(auth, openAI, client);
	const id = auth.oauth.accounts(provider)[0]!.credentialId;
	const exchangeStarted = Promise.withResolvers<void>();
	const finishExchange = Promise.withResolvers<void>();
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
		const form = new URLSearchParams(String(init?.body));
		if (form.get("grant_type") === "refresh_token") {
			exchangeStarted.resolve();
			await finishExchange.promise;
		}
		return openAI.fetch(input, init);
	}) as typeof globalThis.fetch);
	const peerStore = await SqliteAuthCredentialStore.open(dbPath);
	const peer = new AuthStorage(peerStore);
	const contended = Promise.withResolvers<void>();
	const acquire = peerStore.tryAcquireCredentialRefreshLease.bind(peerStore);
	vi.spyOn(peerStore, "tryAcquireCredentialRefreshLease").mockImplementation((rowId, owner, expiresAt) => {
		const acquired = acquire(rowId, owner, expiresAt);
		if (!acquired) contended.resolve();
		return acquired;
	});
	const refresh = auth.oauth.accessById(provider, id, { forceRefresh: true });
	let logout: Promise<OAuthSignOutResult> | undefined;
	try {
		await Promise.race([exchangeStarted.promise, refresh]);
		logout = peer.oauth.signOut(provider, id);
		await Promise.race([contended.promise, logout]);
		expect(openAI.revocationForms).toEqual([]);
		finishExchange.resolve();
		expect(await logout).toEqual({ removed: true });
		expect(openAI.revocationForms.map(form => form.get("token"))).toEqual([`${client}-rotated`]);
		expect(store.listAuthCredentials(provider)).toEqual([]);
	} finally {
		finishExchange.resolve();
		await Promise.allSettled([refresh, logout]);
		peer.close();
	}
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
