import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { withOAuthAccess } from "../src/auth-retry";
import type { OAuthSignOutResult } from "../src/auth/types";
import { AuthStorage, SqliteAuthCredentialStore } from "../src/auth-storage";
import { ProviderHttpError } from "../src/error";
import { withChatGPTAccountMutation } from "../src/registry/oauth/openai-chatgpt-state";
import type { FetchImpl } from "../src/types";
import { diskAuthFixture } from "./helpers/uai1";
import { fixtureJwk, signedToken } from "./registry/oauth/chatgpt-signing-fixture";

const provider = "openai-chatgpt";
const issuer = "https://auth.openai.com";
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
	const refreshForms: URLSearchParams[] = [];
	const revocationForms: URLSearchParams[] = [];
	let nonce: string | null;
	const fetch: FetchImpl = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === `${issuer}/.well-known/jwks.json`) return Response.json({ keys: [fixtureJwk] });
		if (url === `${issuer}/.well-known/openid-configuration`) {
			return Response.json({ issuer, revocation_endpoint: `${issuer}/revoke` });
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
			});
		}
		const idToken = signedToken({
			nonce,
			email: "person@example.test",
			email_verified: true,
			iss: issuer,
			sub: "same-account",
			aud: client,
			exp: Math.floor(Date.now() / 1000) + 3600,
		});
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

async function signIn(
	auth: AuthStorage,
	openAI: OpenAIMock,
	client: string,
	selection = "1",
	signal?: AbortSignal,
): Promise<URL> {
	let authorization: URL | undefined;
	let browser: Promise<Response> | undefined;
	const identity = await auth.oauth.login(provider, {
		signal,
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

it("does not advertise subscription OAuth when an explicit provider key prevents using it", async () => {
	const { auth } = fixture;
	await signIn(auth, mockOpenAI(), "oaiapp_first");
	expect(auth.keys.source(provider)).toEqual({ kind: "oauth", concrete: true });
	const id = auth.oauth.accounts(provider)[0]!.credentialId;
	auth.keys.setConfig(provider, "configured-key");
	expect(auth.keys.source(provider)).toBeUndefined();
	await expect(auth.keys.get(provider)).rejects.toThrow("models.yml configures an apiKey");
	expect(await auth.oauth.access(provider, undefined, { forceRefresh: true })).toBeUndefined();
	expect(await auth.oauth.accessAll(provider, { forceRefresh: true })).toEqual([]);
	expect(await auth.oauth.accessById(provider, id, { forceRefresh: true })).toBeUndefined();
	expect(await auth.keys.peek(provider, { includeExpired: true })).toBeUndefined();
	auth.keys.removeConfig(provider);
	auth.keys.setRuntime(provider, "runtime-key");
	expect((await auth.oauth.access(provider))?.accessToken).toBe("oaiapp_first-access");
	expect(await auth.oauth.accessAll(provider)).toMatchObject([{ ok: true, credentialId: id }]);
	expect(await auth.oauth.accessById(provider, id)).toMatchObject({ ok: true, credentialId: id });
	expect(await auth.keys.peek(provider)).toBe("oaiapp_first-access");
});

it("publishes selection after the registration is committed", async () => {
	const { auth } = fixture;
	const openAI = mockOpenAI();
	const observed: Array<string | undefined> = [];
	const unsubscribe = auth.credentials.onGeneration(() => {
		observed.push(auth.keys.source(provider)?.kind);
	});
	try {
		await signIn(auth, openAI, "oaiapp_first");
		expect(observed.at(-1)).toBe("oauth");
		observed.length = 0;
		await signIn(auth, openAI, "oaiapp_first");
		expect(observed.at(-1)).toBe("oauth");
	} finally {
		unsubscribe();
	}
});

it("does not commit a login cancelled while waiting for the registration lock", async () => {
	const { auth, store } = fixture;
	const openAI = mockOpenAI();
	await signIn(auth, openAI, "oaiapp_first");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const lock = withChatGPTAccountMutation(async () => {
		entered.resolve();
		await release.promise;
	});
	await entered.promise;
	const queued = Promise.withResolvers<void>();
	const wait = scheduler.wait.bind(scheduler);
	vi.spyOn(scheduler, "wait").mockImplementation(async (delay, options) => {
		if (delay === 100) queued.resolve();
		return wait(delay, options);
	});
	const controller = new AbortController();
	const exchanged = Promise.withResolvers<void>();
	const login = signIn(
		auth,
		{
			...openAI,
			fetch: async (input, init) => {
				const response = await openAI.fetch(input, init);
				if (String(input) === `${issuer}/api/accounts/oauth/token`) exchanged.resolve();
				return response;
			},
		},
		"oaiapp_second",
		"2",
		controller.signal,
	);
	try {
		await Promise.all([exchanged.promise, queued.promise]);
		controller.abort();
		release.resolve();
		await expect(login).rejects.toThrow();
		expect(store.listAuthCredentials(provider).map(row => row.credential)).toMatchObject([
			{ clientId: "oaiapp_first" },
		]);
		expect(await auth.keys.peek(provider)).toBe("oaiapp_first-access");
	} finally {
		release.resolve();
		await lock;
		await Promise.allSettled([login]);
	}
});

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
	expect(auth.keys.describe(provider, session)).toContain(`oauth #${id}`);
	expect(await auth.keys.peek(provider)).toBe("oaiapp_second-access");

	const quota = new ProviderHttpError("ChatGPT usage limit reached", 429);
	expect(await auth.limits.rotate(provider, session, { credentialId: id, error: quota })).toMatchObject({
		switched: false,
	});
	expect(store.listCredentialBlocks([id])).toEqual(
		expect.arrayContaining([expect.objectContaining({ credentialId: id, providerKey: `${provider}:oauth` })]),
	);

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
	expect(auth.keys.describe(provider, session)).toBeUndefined();
	expect(auth.keys.describe(provider)).toBeUndefined();
	expect(await auth.keys.peek(provider)).toBeUndefined();
	await expect(auth.keys.getWithCredential(provider, session)).rejects.toThrow(
		"Run /login openai-chatgpt to reconnect",
	);
	const retained = await signIn(auth, openAI, "oaiapp_second", "2");
	expect(retained.searchParams.get("client_id")).toBe("oaiapp_second");
	expect(retained.searchParams.has("id_token_hint")).toBe(false);
	expect(await auth.keys.peek(provider)).toBe("oaiapp_second-access");
});

it("reconnects a stored ID-token registration using a portable URL and manual callback", async () => {
	const { auth, store } = fixture;
	const openAI = mockOpenAI();
	const client = "oaiapp_manual";
	await signIn(auth, openAI, client);
	const credential = store.listAuthCredentials(provider)[0]!.credential;
	if (credential.type !== "oauth") throw new Error("Expected OAuth credential");
	expect(credential.idToken).toEqual(expect.any(String));
	const manual = Promise.withResolvers<string>();
	const identity = await auth.oauth.login(provider, {
		fetch: openAI.fetch,
		onPrompt: async () => "1",
		onManualCodeInput: () => manual.promise,
		onAuth(info) {
			expect(JSON.stringify(info)).not.toContain(credential.idToken!);
			const authorization = new URL(info.url);
			expect(authorization.origin).toBe(issuer);
			expect(authorization.searchParams.has("id_token_hint")).toBe(false);
			openAI.setNonce(authorization.searchParams.get("nonce"));
			const callback = new URL(authorization.searchParams.get("redirect_uri")!);
			callback.searchParams.set("state", authorization.searchParams.get("state")!);
			callback.searchParams.set("code", "code");
			manual.resolve(callback.href);
		},
	});
	expect(identity).toMatchObject({ type: "oauth", email: "person@example.test" });
	expect(await auth.keys.peek(provider)).toBe(`${client}-access`);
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

it("lets reconnect wait for a logout that is blocked on a peer refresh", async () => {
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
	let reconnect: Promise<URL> | undefined;
	const resumeReconnect = Promise.withResolvers<void>();
	try {
		await Promise.race([exchangeStarted.promise, refresh]);
		logout = peer.oauth.signOut(provider, id);
		await Promise.race([contended.promise, logout]);
		expect(openAI.revocationForms).toEqual([]);
		// Drive the real lock acquisition through ten seconds' worth of retry
		// intervals without sleeping. Keep refresh and logout on their real leases.
		const lockStillContended = Promise.withResolvers<void>();
		const wait = scheduler.wait.bind(scheduler);
		let lockDelays = 0;
		vi.spyOn(scheduler, "wait").mockImplementation(async (delay, options) => {
			if (delay !== 100) return wait(delay, options);
			if (++lockDelays === 100) {
				lockStillContended.resolve();
				await resumeReconnect.promise;
			}
		});
		reconnect = signIn(auth, openAI, client);
		await Promise.race([lockStillContended.promise, reconnect]);
		finishExchange.resolve();
		expect(await logout).toEqual({ removed: true });
		resumeReconnect.resolve();
		expect(openAI.revocationForms.map(form => form.get("token"))).toEqual([`${client}-rotated`]);
		await reconnect;
		expect(store.listAuthCredentials(provider).map(row => row.credential)).toMatchObject([
			{ access: `${client}-access`, refresh: `${client}-refresh` },
		]);
		expect(await auth.keys.peek(provider)).toBe(`${client}-access`);
	} finally {
		finishExchange.resolve();
		resumeReconnect.resolve();
		await Promise.allSettled([refresh, logout, reconnect]);
		peer.close();
	}
});

it("does not retry a rejected bearer with a newly selected registration", async () => {
	const { auth } = fixture;
	const openAI = mockOpenAI();
	await signIn(auth, openAI, "oaiapp_first");
	const initial = await auth.keys.getWithCredential(provider, "session");
	await signIn(auth, openAI, "oaiapp_second", "2");
	vi.spyOn(globalThis, "fetch").mockImplementation(openAI.fetch as typeof globalThis.fetch);
	await expect(
		auth.keys.getWithCredential(provider, "session", {
			forceRefresh: true,
			rejectedAccessToken: initial!.oauthAccess,
		}),
	).resolves.toMatchObject({ apiKey: "oaiapp_first-replacement" });
	expect(openAI.refreshForms.map(form => form.get("client_id"))).toEqual(["oaiapp_first"]);
	expect(await auth.keys.getWithCredential(provider, "new-session")).toMatchObject({
		apiKey: "oaiapp_second-access",
	});
	const reauth = await signIn(auth, openAI, "oaiapp_first");
	expect(reauth.searchParams.has("id_token_hint")).toBe(false);
});

it("does not redirect an evicted resolver bearer to the selected registration", async () => {
	const { auth } = fixture;
	const openAI = mockOpenAI();
	await signIn(auth, openAI, "oaiapp_first");
	vi.spyOn(globalThis, "fetch").mockImplementation(openAI.fetch as typeof globalThis.fetch);
	const resolver = auth.keys.resolver(provider);
	const initial = await resolver({ lastChance: false, error: undefined });
	if (!initial || typeof initial === "string") throw new Error("expected stored OAuth credential");
	const error = new ProviderHttpError("Unauthorized", 401);
	expect(await resolver({ lastChance: false, error, previousKey: initial.apiKey })).toMatchObject({
		apiKey: "oaiapp_first-replacement",
	});
	for (let index = 0; index < 9; index++) {
		await signIn(auth, openAI, `oaiapp_other_${index}`, String(index + 2));
		expect(await resolver({ lastChance: false, error: undefined })).toMatchObject({
			apiKey: `oaiapp_other_${index}-access`,
		});
	}
	await auth.oauth.signOut(provider, initial.credentialId!);
	const refreshCount = openAI.refreshForms.length;
	await expect(resolver({ lastChance: false, error, previousKey: initial.apiKey })).rejects.toThrow(
		"The account used for this request is no longer available.",
	);
	expect(openAI.refreshForms).toHaveLength(refreshCount);
	expect((await auth.oauth.access(provider))?.accessToken).toBe("oaiapp_other_8-access");
});

it("preserves the selected registration when its bearer is invalidated", async () => {
	const { auth, store } = fixture;
	const openAI = mockOpenAI();
	await signIn(auth, openAI, "oaiapp_first");
	await signIn(auth, openAI, "oaiapp_second", "2");
	const selected = await auth.keys.getWithCredential(provider, "session");
	if (selected?.credentialId === undefined) throw new Error("Expected a stored registration");
	const { credentialId } = selected;
	expect(await auth.limits.invalidateMatching(provider, selected.apiKey, { sessionId: "session" })).toBe(true);
	expect(
		auth.oauth
			.accounts(provider, "session")
			.filter(account => account.active)
			.map(account => account.credentialId),
	).toEqual([credentialId]);
	expect(store.listCredentialBlocks([credentialId])).toEqual(
		expect.arrayContaining([expect.objectContaining({ credentialId })]),
	);
});

it.each([false, true])("fences direct OAuth 401 retry to its original registration (removed: %p)", async removed => {
	const { auth } = fixture;
	const openAI = mockOpenAI();
	await signIn(auth, openAI, "oaiapp_first");
	const initial = (await auth.oauth.access(provider))!;
	vi.spyOn(globalThis, "fetch").mockImplementation(openAI.fetch as typeof globalThis.fetch);
	const attempts: string[] = [];
	const request = withOAuthAccess(
		auth,
		provider,
		async access => {
			attempts.push(access.accessToken);
			if (attempts.length === 1) {
				await signIn(auth, openAI, "oaiapp_second", "2");
				if (removed) await auth.oauth.signOut(provider, initial.credentialId!);
				throw new ProviderHttpError("Unauthorized", 401);
			}
			return access.accessToken;
		},
		{ seed: initial },
	);

	if (removed) {
		await expect(request).rejects.toThrow("Unauthorized");
		expect(attempts).toEqual(["oaiapp_first-access"]);
		expect(openAI.refreshForms).toEqual([]);
	} else {
		await expect(request).resolves.toBe("oaiapp_first-replacement");
		expect(attempts).toEqual(["oaiapp_first-access", "oaiapp_first-replacement"]);
		expect(openAI.refreshForms.map(form => form.get("client_id"))).toEqual(["oaiapp_first"]);
	}
	expect((await auth.oauth.access(provider))?.accessToken).toBe("oaiapp_second-access");
});

it("fails closed for an unknown rejected registration bearer", async () => {
	const { auth } = fixture;
	const openAI = mockOpenAI();
	await signIn(auth, openAI, "oaiapp_selected");
	vi.spyOn(globalThis, "fetch").mockImplementation(openAI.fetch as typeof globalThis.fetch);
	await expect(
		auth.oauth.access(provider, undefined, { forceRefresh: true, rejectedAccessToken: "unknown-bearer" }),
	).rejects.toThrow("The account used for this request is no longer available.");
	expect(openAI.refreshForms).toEqual([]);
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
		"Run /login openai-chatgpt to reconnect",
	);
	expect(openAI.refreshForms.map(form => form.get("client_id"))).toEqual(["oaiapp_expired"]);
	using db = new Database(dbPath, { readonly: true });
	expect(db.query("SELECT id FROM auth_credentials WHERE provider = ?").all(provider)).toEqual([]);

	const reauth = await signIn(auth, openAI, "oaiapp_expired");
	expect(reauth.searchParams.get("client_id")).toBe("oaiapp_expired");
	expect(reauth.searchParams.has("id_token_hint")).toBe(false);
});

it("does not prepare a sibling when the rejected row disappears after preflight", async () => {
	const { auth, store, dbPath } = fixture;
	const openAI = mockOpenAI();
	await signIn(auth, openAI, "oaiapp_first");
	using db = new Database(dbPath);
	const preparedIds: number[] = [];
	Object.assign(store, {
		prepareForRequest: async (id: number) => {
			preparedIds.push(id);
			return false;
		},
	});
	const retryAuth = new AuthStorage(store);
	await retryAuth.credentials.reload();
	const first = (await retryAuth.oauth.access(provider))!;
	await signIn(auth, openAI, "oaiapp_second", "2");
	const second = store.listAuthCredentials(provider).find(row => row.id !== first.credentialId)!;
	const before = second.credential;
	preparedIds.length = 0;
	const list = store.listAuthCredentials.bind(store);
	let scheduled = false;
	const removed = Promise.withResolvers<void>();
	vi.spyOn(store, "listAuthCredentials").mockImplementation(name => {
		const rows = list(name);
		if (name === provider && !scheduled) {
			scheduled = true;
			queueMicrotask(() => {
				db.query("DELETE FROM auth_credentials WHERE id = ?").run(first.credentialId!);
				void retryAuth.credentials.reload().then(() => removed.resolve());
			});
		}
		return rows;
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(openAI.fetch as typeof globalThis.fetch);
	const result = await retryAuth.oauth.access(provider, undefined, { rejectedAccessToken: first.accessToken });
	await removed.promise;
	expect(result).toBeUndefined();
	expect(preparedIds).not.toContain(second.id);
	expect(openAI.refreshForms).toEqual([]);
	expect(list(provider)).toEqual([second]);
	expect(list(provider)[0]?.credential).toEqual(before);
	expect(store.listCredentialBlocks([second.id])).toEqual([]);
	expect(await store.listDisabledCredentials(provider)).toEqual([]);
});
