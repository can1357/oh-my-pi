import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { loginOpenAIChatGPT, signOutOpenAIChatGPT } from "../../../src/registry/oauth/openai-chatgpt";
import { saveChatGPTRegistration } from "../../../src/registry/oauth/openai-chatgpt-state";
import type { OAuthAuthInfo, OAuthController, OAuthCredentials } from "../../../src/registry/oauth/types";
import type { FetchImpl } from "../../../src/types";
import { fixtureJwk, signedToken } from "./chatgpt-signing-fixture";

const ISSUER = "https://auth.openai.com";
const CLIENT_ID = "issued-client";
const EMAIL = "fixture@example.com";
const SUBJECT = "subject-fixture";
const SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;
const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
const JWKS = `${ISSUER}/.well-known/jwks.json`;
const REVOKE = `${ISSUER}/oauth/revoke`;

type OAuthFixture = {
	fetch: FetchImpl;
	requests: Array<{ url: URL; init?: RequestInit }>;
	setNonce: (nonce: string) => void;
};

let tempDir: TempDir;
let originalAgentDir: string;

beforeEach(() => {
	originalAgentDir = getAgentDir();
	tempDir = TempDir.createSync("@pi-chatgpt-login-");
	setAgentDir(tempDir.path());
});

afterEach(() => {
	setAgentDir(originalAgentDir);
	tempDir.removeSync();
});

async function oauthFixture(options: { tokenResponses?: readonly Response[] } = {}): Promise<OAuthFixture> {
	const requests: Array<{ url: URL; init?: RequestInit }> = [];
	const tokenResponses = [...(options.tokenResponses ?? [])];
	let nonce = "";
	const fetch: FetchImpl = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		requests.push({ url, init });
		if (url.href === DISCOVERY) {
			return Response.json({
				issuer: ISSUER,
				revocation_endpoint: REVOKE,
			});
		}
		if (url.href === JWKS) return Response.json({ keys: [fixtureJwk] });
		if (url.href === TOKEN) {
			const response = tokenResponses.shift();
			if (response) return response;
			const fields = new URLSearchParams(String(init?.body));
			const clientId = fields.get("client_id")!;
			const idToken = signedToken({
				email: EMAIL,
				email_verified: true,
				nonce,
				iss: ISSUER,
				sub: SUBJECT,
				aud: clientId,
				exp: Math.floor(Date.now() / 1000) + 3600,
			});
			return Response.json({
				access_token: "access",
				refresh_token: "refresh",
				expires_in: 3600,
				scope: SCOPE,
				token_type: "Bearer",
				id_token: idToken,
			});
		}
		if (url.href === REVOKE) return new Response(null, { status: 200 });
		throw new Error(`Unexpected request: ${url}`);
	};
	return {
		fetch,
		requests,
		setNonce: value => {
			nonce = value;
		},
	};
}

async function sendCallback(
	info: OAuthAuthInfo,
	fields: Record<string, string> = { code: "code", client_id: CLIENT_ID },
): Promise<Response> {
	const authorization = new URL(info.url);
	const redirectUri = authorization.searchParams.get("redirect_uri");
	if (!redirectUri) throw new Error("Expected public authorization URL");
	const callback = new URL(redirectUri);
	callback.searchParams.set("state", authorization.searchParams.get("state")!);
	for (const [name, value] of Object.entries(fields)) callback.searchParams.append(name, value);
	return fetch(callback);
}

function statePath(): string {
	return `${tempDir.path()}/openai-chatgpt-state.json`;
}

function loginController(
	fx: OAuthFixture,
	onAuth: (info: OAuthAuthInfo) => void,
	extra: Partial<OAuthController> = {},
): OAuthController {
	return { fetch: fx.fetch, onAuth, ...extra };
}

function beginLogin(
	fx: OAuthFixture,
	extra: Partial<OAuthController> = {},
	options: { activeCredentials?: readonly OAuthCredentials[]; callbackTimeoutMs?: number } = {},
) {
	const authorizationReady = Promise.withResolvers<OAuthAuthInfo>();
	const login = loginOpenAIChatGPT(
		loginController(
			fx,
			authorization => {
				authorizationReady.resolve(authorization);
				const url = new URL(authorization.url);
				if (url.origin === ISSUER) fx.setNonce(url.searchParams.get("nonce")!);
			},
			extra,
		),
		options,
	);
	void login.catch(() => {});
	return { login, authorization: () => authorizationReady.promise };
}

describe("ChatGPT OAuth login", () => {
	test("completes an HTTP callback and validates a direct ID token email", async () => {
		const fx = await oauthFixture();
		let manualSignal: AbortSignal | undefined;
		const attempt = beginLogin(fx, {
			onManualCodeInput: signal => {
				manualSignal = signal;
				return Promise.withResolvers<string>().promise;
			},
		});
		const authorization = await attempt.authorization();
		const url = new URL(authorization.url);
		expect(url.origin).toBe(ISSUER);
		expect(url.searchParams.get("client_id")).toBe("dynamic_agent_client");
		expect(url.searchParams.get("agent_name_hint")).toBe("Oh My Pi");
		expect(url.searchParams.get("resource")).toBe("https://api.openai.com/v1");
		expect(url.searchParams.get("scope")).toBe(SCOPE);
		const redirect = new URL(url.searchParams.get("redirect_uri")!);
		expect([redirect.protocol, redirect.hostname, redirect.pathname]).toEqual([
			"http:",
			"127.0.0.1",
			"/auth/callback",
		]);
		expect(redirect.origin).toBe(new URL(authorization.launchUrl!).origin);
		const response = await sendCallback(authorization);
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("referrer-policy")).toBe("no-referrer");
		expect(await response.text()).not.toContain("client_id");
		await expect(attempt.login).resolves.toMatchObject({
			access: "access",
			refresh: "refresh",
			clientId: CLIENT_ID,
			issuer: ISSUER,
			subject: SUBJECT,
			email: EMAIL,
		});
		expect(manualSignal?.aborted).toBe(true);
		const token = fx.requests.find(request => request.url.href === TOKEN)!;
		expect(new URLSearchParams(String(token.init?.body)).get("client_id")).toBe(CLIENT_ID);
		expect(fx.requests.map(request => request.url.href)).toEqual([TOKEN, JWKS]);
		expect(fx.requests[1]?.init?.redirect).toBe("error");
	});

	test("continues listening after the optional paste prompt is dismissed", async () => {
		const fx = await oauthFixture();
		let prompts = 0;
		const dismissed = Promise.withResolvers<void>();
		const attempt = beginLogin(fx, {
			onManualCodeInput: async (_signal, hint) => {
				expect(hint).toContain("full callback URL");
				prompts++;
				dismissed.resolve();
				return undefined;
			},
		});
		const authorization = await attempt.authorization();
		await dismissed.promise;
		expect((await sendCallback(authorization)).status).toBe(200);
		await expect(attempt.login).resolves.toMatchObject({ clientId: CLIENT_ID });
		expect(prompts).toBe(1);
	});

	test("persists its host identity before browser authorization and registration only after verification", async () => {
		const fx = await oauthFixture({ tokenResponses: [Response.json({ access_token: "access" })] });
		const attempt = beginLogin(fx);
		const authorization = await attempt.authorization();
		const before = await Bun.file(statePath()).json();
		expect(before).toMatchObject({ version: 1, hostId: expect.any(String), registrations: [] });
		await sendCallback(authorization);
		await expect(attempt.login).rejects.toMatchObject({ kind: "validation" });
		expect(await Bun.file(statePath()).json()).toMatchObject({ registrations: [] });
	});

	test("keeps registration state in the supplied agent directory", async () => {
		await using profile = await TempDir.create("chatgpt-login-profile-");
		const fx = await oauthFixture();
		let authUrl: URL | undefined;
		await loginOpenAIChatGPT({
			chatGPTAgentDir: profile.path(),
			fetch: fx.fetch,
			onAuth: info => {
				authUrl = new URL(info.url);
				fx.setNonce(authUrl.searchParams.get("nonce")!);
			},
			onManualCodeInput: async () => {
				const callback = new URL(authUrl!.searchParams.get("redirect_uri")!);
				callback.search = new URLSearchParams({
					code: "manual",
					client_id: CLIENT_ID,
					state: authUrl!.searchParams.get("state")!,
				}).toString();
				return callback.href;
			},
		});
		expect(await Bun.file(profile.join("openai-chatgpt-state.json")).json()).toMatchObject({
			registrations: [expect.objectContaining({ clientId: CLIENT_ID })],
		});
		expect(await Bun.file(statePath()).exists()).toBe(false);
	});

	test("requires the full exact manual callback URL", async () => {
		const fx = await oauthFixture();
		const login = loginOpenAIChatGPT({ fetch: fx.fetch, onAuth() {}, onManualCodeInput: async () => "code" });
		void login.catch(() => {});
		await expect(login).rejects.toMatchObject({ kind: "validation" });
	});

	test("accepts a full manual callback and stops waiting on its loopback port", async () => {
		const fx = await oauthFixture();
		let authUrl: URL | undefined;
		const credential = await loginOpenAIChatGPT({
			fetch: fx.fetch,
			onAuth: info => {
				authUrl = new URL(info.url);
				fx.setNonce(authUrl.searchParams.get("nonce")!);
			},
			onManualCodeInput: async () => {
				const url = authUrl!;
				const callback = new URL(url.searchParams.get("redirect_uri")!);
				callback.search = new URLSearchParams({
					code: "manual",
					client_id: CLIENT_ID,
					state: url.searchParams.get("state")!,
				}).toString();
				return callback.href;
			},
		});
		expect(credential.clientId).toBe(CLIENT_ID);
		const token = fx.requests.find(request => request.url.href === TOKEN)!;
		expect(new URLSearchParams(String(token.init?.body)).get("client_id")).toBe(CLIENT_ID);
		await expect(fetch(authUrl!.searchParams.get("redirect_uri")!)).rejects.toBeInstanceOf(Error);
	});

	test("falls back when Bun reports a busy preferred port only in its message", async () => {
		const serve = Bun.serve;
		const spy = spyOn(Bun, "serve").mockImplementation(((options: Bun.Serve.Options<unknown, string>) => {
			if ("port" in options && options.port === 1455)
				throw new Error("Failed to start server. Is port 1455 in use?");
			return serve(options);
		}) as typeof Bun.serve);
		try {
			const fx = await oauthFixture();
			const attempt = beginLogin(fx);
			const authorization = await attempt.authorization();
			const redirect = new URL(new URL(authorization.url).searchParams.get("redirect_uri")!);
			expect(redirect.port).not.toBe("1455");
			expect((await sendCallback(authorization)).status).toBe(200);
			await expect(attempt.login).resolves.toMatchObject({ clientId: CLIENT_ID });
		} finally {
			spy.mockRestore();
		}
	});

	test("rejects duplicate callback fields", async () => {
		const fx = await oauthFixture();
		const attempt = beginLogin(fx);
		const authorization = await attempt.authorization();
		const url = new URL(authorization.url);
		const callback = new URL(url.searchParams.get("redirect_uri")!);
		callback.search = `?state=${url.searchParams.get("state")}&code=one&code=two&client_id=${CLIENT_ID}`;
		expect((await fetch(callback)).status).toBe(400);
		await expect(attempt.login).rejects.toMatchObject({ kind: "validation" });
	});

	test("keeps a legitimate login pending after wrong-state loopback requests", async () => {
		const fx = await oauthFixture();
		const cancellation = new AbortController();
		const attempt = beginLogin(fx, { signal: cancellation.signal });
		const authorization = await attempt.authorization();
		const redirect = new URL(new URL(authorization.url).searchParams.get("redirect_uri")!);
		for (const query of ["?code=forged", "?state=wrong&code=forged"])
			expect((await fetch(`${redirect}${query}`)).status).toBe(400);
		cancellation.abort();
		await expect(attempt.login).rejects.toMatchObject({ name: "LoginCancelledError" });
		await expect(fetch(redirect)).rejects.toBeInstanceOf(Error);
	});

	test("terminates matching-state denials and invalid dynamic registrations", async () => {
		const invalidCallbacks: Record<string, string>[] = [
			{ error: "access_denied" },
			{ client_id: CLIENT_ID },
			{ code: "code" },
			{ code: "code", client_id: "" },
			{ code: "code", client_id: "dynamic_agent_client" },
		];
		for (const fields of invalidCallbacks) {
			const fx = await oauthFixture();
			const attempt = beginLogin(fx);
			const authorization = await attempt.authorization();
			expect((await sendCallback(authorization, fields)).status).toBe(400);
			await expect(attempt.login).rejects.toBeInstanceOf(Error);
			expect(fx.requests).toEqual([]);
		}
	});

	test("times out and cleans up the loopback listener", async () => {
		const fx = await oauthFixture();
		let launchUrl = "";
		const login = loginOpenAIChatGPT(
			loginController(fx, info => {
				launchUrl = info.launchUrl!;
			}),
			{ callbackTimeoutMs: 1 },
		);
		void login.catch(() => {});
		await expect(login).rejects.toMatchObject({ kind: "timeout" });
		await expect(fetch(launchUrl)).rejects.toBeInstanceOf(Error);
	});

	test("selects registrations by one-based choice and hides matching ID-token hints behind launch URL", async () => {
		await saveChatGPTRegistration({ clientId: "registered", issuer: ISSUER, subject: SUBJECT, email: EMAIL });
		const fx = await oauthFixture();
		const active: OAuthCredentials = {
			access: "old",
			refresh: "old",
			expires: 0,
			clientId: "registered",
			issuer: ISSUER,
			subject: SUBJECT,
			idToken: "secret-token",
		};
		const attempt = beginLogin(fx, { onPrompt: async () => "1" }, { activeCredentials: [active] });
		const authorization = await attempt.authorization();
		const portable = new URL(authorization.url);
		expect(portable.origin).toBe(ISSUER);
		expect(portable.searchParams.has("id_token_hint")).toBe(false);
		expect(JSON.stringify(authorization)).not.toContain("secret-token");
		expect(new URL(authorization.launchUrl!).pathname).toMatch(/^\/launch\/[A-Za-z0-9_-]+$/);
		const publicLaunch = await fetch(new URL("/launch", authorization.launchUrl!), { redirect: "manual" });
		expect(publicLaunch.status).toBe(404);
		expect(publicLaunch.headers.get("location")).toBeNull();
		expect(await publicLaunch.text()).not.toContain("secret-token");
		expect(publicLaunch.headers.get("cache-control")).toBe("no-store");
		expect(publicLaunch.headers.get("referrer-policy")).toBe("no-referrer");
		const launch = await fetch(authorization.launchUrl!, { redirect: "manual" });
		expect(launch.status).toBe(302);
		expect(launch.headers.get("cache-control")).toBe("no-store");
		expect(launch.headers.get("referrer-policy")).toBe("no-referrer");
		const location = launch.headers.get("location")!;
		expect(location).toContain("id_token_hint=secret-token");
		const url = new URL(location);
		expect(url.searchParams.get("client_id")).toBe("registered");
		expect(url.searchParams.has("agent_name_hint")).toBe(false);
		expect(url.searchParams.get("state")).toBe(portable.searchParams.get("state"));
		expect(url.searchParams.get("nonce")).toBe(portable.searchParams.get("nonce"));
		expect(url.searchParams.get("code_challenge")).toBe(portable.searchParams.get("code_challenge"));
		const callback = new URL(url.searchParams.get("redirect_uri")!);
		callback.searchParams.set("state", url.searchParams.get("state")!);
		callback.searchParams.set("code", "code");
		expect((await fetch(callback)).status).toBe(200);
		await expect(attempt.login).resolves.toMatchObject({ clientId: "registered" });
	});

	test("accepts Register another account as the final prompt option", async () => {
		await saveChatGPTRegistration({ clientId: "old", issuer: ISSUER, subject: "old" });
		const fx = await oauthFixture();
		const attempt = beginLogin(fx, { onPrompt: async () => "2" });
		const authorization = await attempt.authorization();
		expect(new URL(authorization.url).searchParams.get("client_id")).toBe("dynamic_agent_client");
		await sendCallback(authorization);
		await expect(attempt.login).resolves.toMatchObject({ clientId: CLIENT_ID });
	});

	test("retries one invalid_grant with the issued client ID and no more", async () => {
		const fx = await oauthFixture({ tokenResponses: [Response.json({ error: "invalid_grant" }, { status: 400 })] });
		const authorizations: URL[] = [];
		const login = loginOpenAIChatGPT(
			loginController(fx, info => {
				const url = new URL(info.url);
				authorizations.push(url);
				fx.setNonce(url.searchParams.get("nonce")!);
				void sendCallback(info, { code: `code-${authorizations.length}`, client_id: CLIENT_ID });
			}),
		);
		await expect(login).resolves.toMatchObject({ clientId: CLIENT_ID });
		expect(authorizations.map(url => url.searchParams.get("client_id"))).toEqual(["dynamic_agent_client", CLIENT_ID]);
		const [initial, recovered] = authorizations;
		expect(initial!.searchParams.get("ext_agent_host_id")).toBe(recovered!.searchParams.get("ext_agent_host_id"));
		for (const field of ["state", "nonce", "code_challenge"]) {
			expect(initial!.searchParams.get(field)).not.toBe(recovered!.searchParams.get(field));
		}
		const tokenBodies = fx.requests
			.filter(({ url }) => url.href === TOKEN)
			.map(({ init }) => new URLSearchParams(String(init?.body)));
		expect(tokenBodies.map(body => body.get("code"))).toEqual(["code-1", "code-2"]);
		expect(tokenBodies[0]!.get("code_verifier")).not.toBe(tokenBodies[1]!.get("code_verifier"));
	});

	test("stops recovery after a second invalid_grant without saving a registration", async () => {
		const fx = await oauthFixture({
			tokenResponses: Array.from({ length: 2 }, () => Response.json({ error: "invalid_grant" }, { status: 400 })),
		});
		let attempts = 0;
		await expect(
			loginOpenAIChatGPT(
				loginController(fx, info => {
					void sendCallback(info, { code: `code-${++attempts}`, client_id: CLIENT_ID });
				}),
			),
		).rejects.toMatchObject({ code: "invalid_grant" });
		expect(attempts).toBe(2);
		expect(await Bun.file(statePath()).json()).toMatchObject({ registrations: [] });
	});

	test("rejects a mismatched callback client before contacting the token endpoint", async () => {
		await saveChatGPTRegistration({ clientId: "registered", issuer: ISSUER, subject: SUBJECT });
		const fx = await oauthFixture();
		const attempt = beginLogin(fx, { onPrompt: async () => "1" });
		expect((await sendCallback(await attempt.authorization(), { code: "code", client_id: "another" })).status).toBe(
			400,
		);
		await expect(attempt.login).rejects.toThrow("different registration");
		expect(fx.requests).toEqual([]);
	});

	test("will not replace a selected registration when the verified subject changes", async () => {
		await saveChatGPTRegistration({ clientId: "registered", issuer: ISSUER, subject: "original subject" });
		const fx = await oauthFixture();
		const attempt = beginLogin(fx, { onPrompt: async () => "1" });
		await sendCallback(await attempt.authorization(), { code: "code" });
		await expect(attempt.login).rejects.toThrow("different account");
		expect(await Bun.file(statePath()).json()).toMatchObject({
			registrations: [{ clientId: "registered", subject: "original subject" }],
		});
	});

	test("retains registration metadata and accepts an empty successful revoke response", async () => {
		const fx = await oauthFixture();
		await saveChatGPTRegistration({ clientId: CLIENT_ID, issuer: ISSUER, subject: SUBJECT, email: EMAIL });
		await signOutOpenAIChatGPT(
			{
				access: "access",
				refresh: "refresh",
				expires: 0,
				clientId: CLIENT_ID,
				issuer: ISSUER,
				subject: SUBJECT,
				email: "old@example.com",
			},
			{ fetch: fx.fetch },
		);
		expect(await Bun.file(statePath()).json()).toMatchObject({
			registrations: [
				expect.objectContaining({ clientId: CLIENT_ID, issuer: ISSUER, subject: SUBJECT, email: EMAIL }),
			],
		});
		expect(fx.requests.at(-1)?.url.href).toBe(REVOKE);
		const attempt = beginLogin(fx, { onPrompt: async () => "1" });
		const info = await attempt.authorization();
		expect(new URL(info.url).searchParams.get("client_id")).toBe(CLIENT_ID);
		expect(new URL(info.url).searchParams.has("id_token_hint")).toBe(false);
		await sendCallback(info, { code: "code" });
		await expect(attempt.login).resolves.toMatchObject({ clientId: CLIENT_ID });
	});
});
