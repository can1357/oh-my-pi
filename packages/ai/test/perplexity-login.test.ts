import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { LoginCancelledError, OAuthError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { OAuthController, OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";

const SECURE = "Path=/; HttpOnly; Secure";
const noBrowser = async (): Promise<string> => {
	throw new Error("Email login must not open a browser");
};

async function loginPerplexity(callbacks: Partial<OAuthController>): Promise<OAuthCredentials> {
	const result = await getProviderDefinition("perplexity")?.login?.({
		onAuth: () => {},
		onPrompt: async () => "",
		...callbacks,
	});
	if (!result || typeof result === "string") throw new Error("expected Perplexity OAuth credentials");
	return result;
}

/** Prompt answers in order; an extra prompt fails the login. */
const answering =
	(...answers: string[]) =>
	async () =>
		answers.shift() ?? Promise.reject(new Error("Unexpected extra prompt"));

type Request = { path: string; cookie: string | null; body: unknown };

/** Auth server answering by path; records path, cookies, and JSON body. Unexpected global fetches fail. */
function authServer(respond: (path: string, index: number) => Response) {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected global fetch"));
	const requests: Request[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const path = new URL(String(input)).pathname;
		requests.push({
			path,
			cookie: new Headers(init?.headers).get("Cookie"),
			body: init?.body ? JSON.parse(String(init.body)) : undefined,
		});
		return respond(path, requests.length);
	};
	return { fetch, requests };
}

function withCookies(body: unknown, ...cookies: string[]): Response {
	const headers = new Headers({ "Content-Type": "application/json" });
	for (const cookie of cookies) headers.append("Set-Cookie", `${cookie}; ${SECURE}`);
	return new Response(JSON.stringify(body), { headers });
}

const savedNoBorrow = Bun.env.PI_AUTH_NO_BORROW;
beforeEach(() => {
	Bun.env.PI_AUTH_NO_BORROW = "1";
});
afterEach(() => {
	if (savedNoBorrow === undefined) delete Bun.env.PI_AUTH_NO_BORROW;
	else Bun.env.PI_AUTH_NO_BORROW = savedNoBorrow;
	vi.restoreAllMocks();
});

describe("Perplexity email OTP login", () => {
	it.each(["token", "challenge_token"])("replays cookies and accepts the %s OTP response field", async tokenField => {
		const { fetch, requests } = authServer(path => {
			if (path.endsWith("/csrf"))
				return withCookies(
					{ csrfToken: "csrf-token" },
					"next-auth.csrf-token=csrf-cookie",
					"__cf_bm=cloudflare-cookie",
				);
			if (path.endsWith("/signin-email")) return withCookies({}, "next-auth.callback-url=callback-cookie");
			return Response.json({ [tokenField]: "perplexity-jwe", status: "success" });
		});
		const credentials = await loginPerplexity({ fetch, onPrompt: answering("user@example.com", "123456") });
		expect(credentials.access).toBe("perplexity-jwe");
		expect(requests.map(request => request.path)).toEqual([
			"/api/auth/csrf",
			"/api/auth/signin-email",
			"/api/auth/signin-otp",
		]);
		const cookies = requests.map(request => new Set(request.cookie?.split("; ") ?? []));
		expect(cookies).toEqual([
			new Set(),
			new Set(["next-auth.csrf-token=csrf-cookie", "__cf_bm=cloudflare-cookie"]),
			new Set([
				"next-auth.csrf-token=csrf-cookie",
				"__cf_bm=cloudflare-cookie",
				"next-auth.callback-url=callback-cookie",
			]),
		]);
	});

	it("completes an authenticator challenge after email OTP verification", async () => {
		const { fetch, requests } = authServer((path, index) => {
			if (path.endsWith("/csrf"))
				return withCookies({ csrfToken: "csrf-token" }, "next-auth.csrf-token=csrf-cookie");
			if (path.endsWith("/signin-email")) return new Response("{}");
			if (index === 3)
				return Response.json({ challenge_token: "perplexity-challenge", status: "totp_challenge_required" });
			if (path.endsWith("/totp/challenge-verify"))
				return withCookies(
					{ redirect_url: "https://www.perplexity.ai/" },
					"next-auth.session-token=session-cookie",
				);
			throw new Error(`Unexpected request: ${path}`);
		});
		const credentials = await loginPerplexity({
			fetch,
			onPrompt: answering("email", "user@example.com", "123456", "654321"),
			onBrowserSession: noBrowser,
		});
		expect(credentials.access).toBe("session-cookie");
		expect(requests.map(request => request.path)).toEqual([
			"/api/auth/csrf",
			"/api/auth/signin-email",
			"/api/auth/signin-otp",
			"/api/auth/totp/challenge-verify",
		]);
		expect(requests[3]).toMatchObject({
			body: { token: "perplexity-challenge", code: "654321" },
			cookie: "next-auth.csrf-token=csrf-cookie",
		});
	});

	it("sends the code to an email address entered at the login-method prompt", async () => {
		const { fetch, requests } = authServer(path => {
			if (path.endsWith("/csrf")) return Response.json({ csrfToken: "csrf-token" });
			if (path.endsWith("/signin-email")) return new Response("{}");
			return Response.json({ token: "perplexity-jwe", status: "success" });
		});
		const credentials = await loginPerplexity({
			fetch,
			onPrompt: answering(" user@example.com ", "123456"),
			onBrowserSession: noBrowser,
		});
		expect(credentials.access).toBe("perplexity-jwe");
		expect(requests.find(request => request.path.endsWith("/signin-email"))?.body).toEqual({
			email: "user@example.com",
			csrfToken: "csrf-token",
		});
	});

	it("rejects a login-method answer that is neither a method nor an email address", async () => {
		const fetch = vi.fn(async () => Response.json({ csrfToken: "csrf-token" }));
		await expect(
			loginPerplexity({ fetch, onPrompt: async () => "Vlad <vlad@example.com>", onBrowserSession: noBrowser }),
		).rejects.toBeInstanceOf(OAuthError);
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("Perplexity browser SSO login", () => {
	it("stores a validated browser session without prompting for the secret", async () => {
		const storage = await AuthStorage.create(":memory:");
		const token = "sso-session-cookie";
		try {
			const identity = await storage.oauth.login("perplexity", {
				onAuth: () => {
					throw new Error("The host already owns the login browser");
				},
				onPrompt: answering(" SSO "),
				onBrowserSession: async request => {
					expect(request).toEqual({
						url: "https://www.perplexity.ai/auth/signin",
						cookieNames: ["__Secure-next-auth.session-token", "next-auth.session-token"],
					});
					return token;
				},
				fetch: async (input, init) => {
					expect(String(input)).toBe("https://www.perplexity.ai/api/auth/session");
					expect(new Headers(init?.headers).get("Cookie")).toBe(`__Secure-next-auth.session-token=${token}`);
					expect(init?.redirect).toBe("error");
					return Response.json({ user: { email: "sso@example.com" } });
				},
			});
			expect(identity).toMatchObject({ type: "oauth", email: "sso@example.com" });
			expect((await storage.oauth.access("perplexity"))?.accessToken).toBe(token);
		} finally {
			storage.close();
		}
	});

	it.each([
		["a successful response without an authenticated identity", "invalid-session", true],
		// Cookie-header injection is refused before contacting the service.
		["cookie-header injection", "session; another-cookie=value", false],
	])("rejects %s", async (_label, session, contacted) => {
		const fetch = vi.fn(async () => Response.json({ user: { email: contacted ? " " : "sso@example.com" } }));
		await expect(loginPerplexity({ onBrowserSession: async () => session, fetch })).rejects.toBeInstanceOf(
			OAuthError,
		);
		expect(fetch).toHaveBeenCalledTimes(contacted ? 1 : 0);
	});

	it.each<[string, (token: string) => Response, new (...args: never[]) => Error, RegExp]>([
		["an HTTP failure status", token => new Response(`Rejected ${token}`, { status: 403 }), ProviderHttpError, /403/],
		[
			"malformed JSON",
			token => {
				const response = new Response(token);
				vi.spyOn(response, "json").mockImplementation(async () => JSON.parse(await response.text()));
				return response;
			},
			OAuthError,
			/./,
		],
	])("surfaces %s without exposing the session or response body", async (_label, respond, errorClass, message) => {
		const token = "PrivateSessionTokenDontLog";
		const result = loginPerplexity({ onBrowserSession: async () => token, fetch: async () => respond(token) });
		await expect(result).rejects.toBeInstanceOf(errorClass);
		await expect(result).rejects.not.toThrow(token);
		await expect(result).rejects.toThrow(message);
	});

	it("rejects a cookie returned after the user cancels browser sign-in", async () => {
		const controller = new AbortController();
		const captureStarted = Promise.withResolvers<void>();
		const captured = Promise.withResolvers<string>();
		const fetch = vi.fn(async () => Response.json({ user: { email: "sso@example.com" } }));
		const result = loginPerplexity({
			signal: controller.signal,
			onBrowserSession: () => {
				captureStarted.resolve();
				return captured.promise;
			},
			fetch,
		});
		await captureStarted.promise;
		controller.abort();
		captured.resolve("late-session-cookie");
		await expect(result).rejects.toBeInstanceOf(LoginCancelledError);
		expect(fetch).not.toHaveBeenCalled();
	});

	it("does not save credentials when validation finishes after cancellation", async () => {
		const storage = await AuthStorage.create(":memory:");
		const controller = new AbortController();
		const validationStarted = Promise.withResolvers<void>();
		const response = Promise.withResolvers<Response>();
		try {
			const result = storage.oauth.login("perplexity", {
				signal: controller.signal,
				onAuth: () => {},
				onPrompt: async () => "",
				onBrowserSession: async () => "session-cookie",
				fetch: () => {
					validationStarted.resolve();
					return response.promise;
				},
			});
			await validationStarted.promise;
			controller.abort();
			response.resolve(Response.json({ user: { email: "sso@example.com" } }));
			await expect(result).rejects.toBeInstanceOf(LoginCancelledError);
			expect(storage.credentials.all().perplexity).toBeUndefined();
		} finally {
			storage.close();
		}
	});
});
