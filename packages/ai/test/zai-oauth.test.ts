import type { Mock } from "bun:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { refreshProviderOAuthToken } from "@oh-my-pi/pi-ai/registry/oauth";
import * as nativeSchemeCallback from "@oh-my-pi/pi-ai/registry/oauth/native-scheme-callback";
import type { OAuthCredentials, OAuthController } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";

const CLIENT_ID = "client_P8X5CMWmlaRO9gyO-KSqtg";
const AUTHORIZE_URL = "https://chat.z.ai/api/oauth/authorize";
const TOKEN_URL = "https://zcode.z.ai/api/v1/oauth/token";
const BUSINESS_LOGIN_URL = "https://api.z.ai/api/auth/z/login";
const BIZ_BASE = "https://api.z.ai";
const CUSTOMER_URL = `${BIZ_BASE}/api/biz/customer/getCustomerInfo`;
const KEYS_URL = `${BIZ_BASE}/api/biz/v1/organization/org-1/projects/proj-1/api_keys`;
const REDIRECT_URI = "zcode://zai-auth/callback";

interface RecordedRequest {
	url: string;
	method: string;
	body: unknown;
	authorization: string | null;
}

const tokenEnvelope = (data: unknown) => Response.json({ code: 0, data });
const bizEnvelope = (data: unknown) => Response.json({ code: 200, success: true, data });

async function loginZai(fetch?: FetchImpl, options: OAuthController = {}): Promise<OAuthCredentials> {
	const login = getProviderDefinition("zai-coding-plan")?.login;
	if (!login) throw new Error("zai-coding-plan login is unavailable");
	let state: string | null = null;
	const credentials = await login({
		fetch,
		onManualCodeInput: async () => `auth-code#${state}`,
		...options,
		onAuth: info => {
			state = new URL(info.url).searchParams.get("state");
			options.onAuth?.(info);
		},
	});
	if (!credentials || typeof credentials === "string") throw new Error("expected structured credentials");
	return credentials;
}

// `zai-coding-plan` stores its credential as `zai`, so the stored provider owns refresh.
async function refreshZai(credentials: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials> {
	return refreshProviderOAuthToken("zai", credentials, signal);
}

function makeBizFetch(
	options: {
		existingKeys?: Array<Record<string, unknown>>;
		tokenResponse?: Response;
		businessResponse?: Response;
		customerResponse?: Response;
		keyListResponse?: Response;
	} = {},
) {
	const requests: RecordedRequest[] = [];
	const fetchMock: FetchImpl = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		const method = init?.method ?? "GET";
		init?.signal?.throwIfAborted();
		const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined;
		requests.push({ url, method, body, authorization: new Headers(init?.headers).get("Authorization") });
		switch (url) {
			case TOKEN_URL:
				return (
					options.tokenResponse ??
					tokenEnvelope({
						token: "zcode-jwt",
						zai: { access_token: "oauth-access-token" },
						user: { email: "user@example.com", id: "user-42" },
					})
				);
			case BUSINESS_LOGIN_URL:
				return options.businessResponse ?? bizEnvelope({ access_token: "biz-token", expires_in: 3600 });
			case CUSTOMER_URL:
				return (
					options.customerResponse ??
					bizEnvelope({
						organizations: [
							{ organizationId: "org-1", isDefault: true, projects: [{ projectId: "proj-1", isDefault: true }] },
						],
					})
				);
			case KEYS_URL:
				if (method === "GET") return options.keyListResponse ?? bizEnvelope(options.existingKeys ?? []);
				if (method === "POST")
					return bizEnvelope({ name: "oh-my-pi", apiKey: "created-key", secretKey: "created-secret" });
				break;
		}
		const suffix = "/access_tokens";
		if (url.startsWith(`${KEYS_URL}/`) && url.endsWith(suffix) && method === "POST") {
			const apiKeyId = decodeURIComponent(url.slice(`${KEYS_URL}/`.length, -suffix.length));
			return bizEnvelope({ accessToken: `pat-for-${apiKeyId}`, tokenType: "Bearer", expiresIn: 3600 });
		}
		throw new Error(`unexpected fetch: ${method} ${url}`);
	};
	return { fetchMock, requests };
}

let nativeReceiverSpy: Mock<typeof nativeSchemeCallback.createNativeSchemeCallbackReceiver>;

beforeEach(() => {
	nativeReceiverSpy = vi
		.spyOn(nativeSchemeCallback, "createNativeSchemeCallbackReceiver")
		.mockResolvedValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** Simulate the native callback after the actual authorization URL provides its state. */
function captureNative(dispose: () => void, events: string[] = []): OAuthController {
	const state = Promise.withResolvers<string | null>();
	nativeReceiverSpy.mockImplementation(async scheme => {
		events.push(`listen:${scheme}`);
		return {
			async waitForCallback() {
				const nonce = await state.promise;
				events.push("callback");
				return `${REDIRECT_URI}?code=auth-code&state=${nonce}`;
			},
			async dispose() {
				events.push("dispose");
				dispose();
			},
		};
	});
	return {
		onAuth: info => {
			events.push("auth");
			state.resolve(new URL(info.url).searchParams.get("state"));
		},
	};
}

function waitForAbort(onAbort: () => void) {
	return (signal?: AbortSignal) => {
		const pending = Promise.withResolvers<string>();
		signal?.addEventListener(
			"abort",
			() => {
				onAbort();
				pending.reject(new Error("callback wait aborted"));
			},
			{ once: true },
		);
		return pending.promise;
	};
}

describe("zai oauth flow", () => {
	it("advertises the ZCode desktop-scheme redirect and binds no callback server (#10745)", async () => {
		const serveSpy = vi.spyOn(Bun, "serve");
		const controller = new AbortController();
		let url = "";
		const error = await loginZai(undefined, {
			signal: controller.signal,
			onAuth: info => {
				url = info.url;
				controller.abort();
			},
		}).catch((caught: unknown) => caught);
		const authUrl = new URL(url);

		expect(authUrl.origin + authUrl.pathname).toBe(AUTHORIZE_URL);
		expect(authUrl.searchParams.get("client_id")).toBe(CLIENT_ID);
		expect(authUrl.searchParams.get("response_type")).toBe("code");
		expect(authUrl.searchParams.get("redirect_uri")).toBe(REDIRECT_URI);
		expect(authUrl.searchParams.get("state")).not.toBeNull();
		expect(authUrl.searchParams.get("code_challenge")).toBeNull();
		expect(authUrl.searchParams.get("code_challenge_method")).toBeNull();
		expect(error).toBeInstanceOf(AIError.LoginCancelledError);
		expect(serveSpy).not.toHaveBeenCalled();
		expect(nativeReceiverSpy).toHaveBeenCalledWith("zcode", { signal: controller.signal });
	});

	it("falls back to pasted input when native callback setup fails", async () => {
		const { fetchMock } = makeBizFetch();
		const progress: string[] = [];
		nativeReceiverSpy.mockRejectedValueOnce(new Error("registration denied"));
		const credentials = await loginZai(fetchMock, { onProgress: message => progress.push(message) });
		expect(credentials.access).toBe("pat-for-created-key");
		expect(progress).toContain(
			"Native OAuth callback setup failed; paste the authorization code instead: registration denied",
		);
	});

	it("accepts native callback and aborts the losing pasted input", async () => {
		const { fetchMock } = makeBizFetch();
		const events: string[] = [];
		const options = captureNative(() => {}, events);
		const manual = vi.fn(waitForAbort(() => events.push("manual-abort")));
		const credentials = await loginZai(fetchMock, { ...options, onManualCodeInput: manual });
		expect(credentials.access).toBe("pat-for-created-key");
		expect(events.filter(event => event !== "manual-abort")).toEqual(["listen:zcode", "auth", "callback", "dispose"]);
		expect(events).toContain("manual-abort");
		expect(manual).toHaveBeenCalledTimes(1);
	});

	it("accepts pasted input and aborts the losing active native wait", async () => {
		const { fetchMock, requests } = makeBizFetch();
		let aborted = false;
		nativeReceiverSpy.mockResolvedValueOnce({
			async dispose() {},
			waitForCallback: waitForAbort(() => {
				aborted = true;
			}),
		});
		const credentials = await loginZai(fetchMock);
		expect(credentials.access).toBe("pat-for-created-key");
		expect(aborted).toBe(true);
		expect(requests[0]?.body).toMatchObject({ code: "auth-code" });
	});

	it("settles the native wait when onAuth cancels synchronously", async () => {
		const controller = new AbortController();
		const events: string[] = [];
		const wait = waitForAbort(() => events.push("wait-abort"));
		nativeReceiverSpy.mockResolvedValueOnce({
			async dispose() {
				events.push("dispose");
			},
			waitForCallback(signal) {
				events.push("wait");
				return wait(signal);
			},
		});
		await expect(
			loginZai(undefined, {
				signal: controller.signal,
				onAuth: () => controller.abort("cancelled in onAuth"),
			}),
		).rejects.toBeInstanceOf(AIError.LoginCancelledError);
		expect(events).toEqual(["wait", "wait-abort", "dispose"]);
	});

	it.each([false, true])("cleanup failure does not hide the token exchange outcome (failed=%s)", async failed => {
		const { fetchMock, requests } = makeBizFetch({
			tokenResponse: failed ? Response.json({ code: 1, msg: "token rejected" }) : undefined,
		});
		const progress: string[] = [];
		const counts: number[] = [];
		const options = captureNative(() => {
			counts.push(requests.length);
			throw new Error("restore retained in recovery journal");
		});
		const result = loginZai(fetchMock, {
			...options,
			onProgress: message => progress.push(message),
			onManualCodeInput: waitForAbort(() => {}),
		});
		if (failed) {
			const error = await result.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(AIError.OAuthError);
			expect(error).toHaveProperty("message", expect.stringContaining("token rejected"));
		} else {
			expect((await result).access).toBe("pat-for-created-key");
		}
		expect(counts).toEqual([failed ? 1 : 6]);
		expect(progress).toContain(
			"Native OAuth callback cleanup failed; recovery information was retained: restore retained in recovery journal",
		);
	});

	it("exchanges the code, does business-login, then issues a project token for a new key", async () => {
		const { fetchMock, requests } = makeBizFetch();

		const before = Date.now();
		const creds = await loginZai(fetchMock);

		expect(creds).toMatchObject({
			access: "pat-for-created-key",
			refresh: "biz-token",
			email: "user@example.com",
			accountId: "user-42",
		});
		expect(creds.expires).toBeGreaterThanOrEqual(before + 3600_000);
		expect(creds.expires).toBeLessThanOrEqual(Date.now() + 3600_000);
		expect(requests.map(r => `${r.method} ${r.url}`)).toEqual([
			`POST ${TOKEN_URL}`,
			`POST ${BUSINESS_LOGIN_URL}`,
			`GET ${CUSTOMER_URL}`,
			`GET ${KEYS_URL}`,
			`POST ${KEYS_URL}`,
			`POST ${KEYS_URL}/created-key/access_tokens`,
		]);

		// Token exchange body is ZCode's non-RFC JSON shape.
		expect(requests[0]?.body).toEqual({
			provider: "zai",
			code: "auth-code",
			redirect_uri: REDIRECT_URI,
			state: expect.any(String),
		});
		expect(requests[1]?.body).toEqual({ token: "oauth-access-token" });
		for (const bizReq of requests.slice(2)) {
			expect(bizReq.authorization).toBe("Bearer biz-token");
		}
		expect(requests[4]?.body).toEqual({ name: "oh-my-pi", usageScene: 1 });
		expect(requests[5]?.body).toEqual({ clientType: "zcode", clientVersion: expect.any(String) });
	});

	it("reuses OMP's existing key instead of ZCode's or creating another", async () => {
		const { fetchMock, requests } = makeBizFetch({
			existingKeys: [
				{ name: "zcode-api-key", apiKey: "zcode-key", secretKey: "*****aaaa" },
				{ name: "oh-my-pi", apiKey: "existing-key", secretKey: "*****pz5Y" },
			],
		});

		const creds = await loginZai(fetchMock);

		expect(creds.access).toBe("pat-for-existing-key");
		expect(requests.some(r => r.method === "POST" && r.url === KEYS_URL)).toBe(false);
		expect(requests.at(-1)).toMatchObject({ method: "POST", url: `${KEYS_URL}/existing-key/access_tokens` });
	});

	describe("refresh", () => {
		const stored: OAuthCredentials = {
			access: "pat-expired",
			refresh: "biz-token",
			expires: 0,
			email: "user@example.com",
			accountId: "user-42",
		};

		it("issues a new project token from the stored biz token without signing in again", async () => {
			const { fetchMock, requests } = makeBizFetch({ existingKeys: [{ name: "oh-my-pi", apiKey: "existing-key" }] });
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as typeof fetch);

			const before = Date.now();
			const refreshed = await refreshZai(stored);

			expect(refreshed).toMatchObject({
				access: "pat-for-existing-key",
				refresh: "biz-token",
				email: "user@example.com",
			});
			expect(refreshed.expires).toBeGreaterThanOrEqual(before + 3600_000);
			expect(refreshed.expires).toBeLessThanOrEqual(Date.now() + 3600_000);
			expect(requests.map(r => `${r.method} ${r.url}`)).toEqual([
				`GET ${CUSTOMER_URL}`,
				`GET ${KEYS_URL}`,
				`POST ${KEYS_URL}/existing-key/access_tokens`,
			]);
			expect(requests.every(r => r.authorization === "Bearer biz-token")).toBe(true);
		});

		it.each([
			["an HTTP 200 envelope with code 401", () => Response.json({ code: 401, msg: "service unavailable" })],
			["HTTP 401", () => new Response("token expired, service temporarily unavailable", { status: 401 })],
		])(
			"reports an expired biz token (%s) as a dead grant even when its message reads as transient",
			async (_, reject) => {
				const { fetchMock } = makeBizFetch({ keyListResponse: reject() });
				vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as typeof fetch);

				const error = await refreshZai(stored).catch((caught: unknown) => caught);

				expect(error).toBeInstanceOf(AIError.OAuthError);
				expect(error).toHaveProperty("kind", "token-refresh");
				expect(AIError.isDefinitiveOAuthFailure(error)).toBe(true);
			},
		);

		it("fails on an OMP-named key without an ID instead of creating a duplicate", async () => {
			const { fetchMock, requests } = makeBizFetch({ existingKeys: [{ name: "oh-my-pi" }] });
			vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock as typeof fetch);

			await expect(refreshZai(stored)).rejects.toThrow("returned no apiKey");
			expect(requests.map(r => `${r.method} ${r.url}`)).toEqual([`GET ${CUSTOMER_URL}`, `GET ${KEYS_URL}`]);
		});

		it("stops issuing requests once the refresh is aborted", async () => {
			const { fetchMock, requests } = makeBizFetch();
			const controller = new AbortController();
			vi.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
				const response = await fetchMock(input, init);
				controller.abort();
				return response;
			}) as typeof fetch);

			await expect(refreshZai(stored, controller.signal)).rejects.toThrow();
			expect(requests.map(r => r.url)).toEqual([CUSTOMER_URL]);
		});

		it("asks for a new sign-in when the stored login predates project tokens", async () => {
			const fetchSpy = vi.spyOn(globalThis, "fetch");

			const error = await refreshZai({ access: "legacy-key.secret", refresh: "", expires: 8.64e15 }).catch(
				(caught: unknown) => caught,
			);

			expect(error).toBeInstanceOf(AIError.OAuthError);
			expect(AIError.isDefinitiveOAuthFailure(error)).toBe(true);
			expect(fetchSpy).not.toHaveBeenCalled();
		});
	});

	it("resolves the default organization and project from the nested customer response", async () => {
		const { fetchMock, requests } = makeBizFetch({
			customerResponse: bizEnvelope({
				organizations: [
					{ organizationId: "org-other", isDefault: false, projects: [{ projectId: "proj-x", isDefault: true }] },
					{
						organizationId: "org-default",
						isDefault: true,
						projects: [
							{ projectId: "proj-a", isDefault: false },
							{ projectId: "proj-default", isDefault: true },
						],
					},
				],
			}),
		});
		const keysUrl = `${BIZ_BASE}/api/biz/v1/organization/org-default/projects/proj-default/api_keys`;
		await expect(loginZai(fetchMock)).rejects.toThrow(`unexpected fetch: GET ${keysUrl}`);
		expect(requests.at(-1)?.url).toBe(keysUrl);
	});

	it.each([
		["non-zero token code", () => ({ tokenResponse: Response.json({ code: 1, msg: "nope" }) }), "nope"],
		[
			"unsuccessful business login",
			() => ({ businessResponse: Response.json({ code: 401, success: false }) }),
			"business login failed",
		],
		[
			"missing access token",
			() => ({ tokenResponse: tokenEnvelope({ token: "zcode-jwt", user: {} }) }),
			"missing access token",
		],
	] as const)("surfaces an OAuthError for %s", async (_label, options, message) => {
		const { fetchMock } = makeBizFetch(options());
		const error = await loginZai(fetchMock).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AIError.OAuthError);
		expect(error).toHaveProperty("message", expect.stringContaining(message));
	});
});
