import { describe, expect, it, spyOn } from "bun:test";
import type { ApiKeyResolveContext, OAuthAccess, OAuthAccessSource, WithAuthOptions } from "@oh-my-pi/pi-ai";
import {
	AUTH_RETRY_MAX_ATTEMPTS,
	isAuthRetryableError,
	refreshReasonFor,
	resolveApiKeyOnce,
	withAuth,
	withOAuthAccess,
} from "@oh-my-pi/pi-ai";
import { MissingApiKeyError, OAuthError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { logger } from "@oh-my-pi/pi-utils";

function authError(status = 401): Error & { status: number } {
	return Object.assign(new Error(`${status} authentication_error`), { status });
}

function usageLimitError(): Error & { status: number } {
	return Object.assign(new Error("You have hit your ChatGPT usage limit (pro plan). Try again in ~158 min."), {
		status: 429,
	});
}

const invalidated = new Error("Encountered invalidated oauth token for user, failing request");
const denied = () => authError(403);
const opaque = () => Object.assign(new Error(""), { status: 429 });
const openRouterQuota = () => Object.assign(new Error("429 Rate limit exceeded: free-models-per-day"), { status: 429 });
const revoked = () =>
	Object.assign(
		new Error("403 OAuth token has been revoked. Please obtain a new token or refresh your existing token."),
		{ status: 403 },
	);
const concurrent = () => Object.assign(new Error("concurrent requests limit reached"), { status: 403 });
const notAttempted = async () => {
	throw new Error("unexpected provider attempt");
};

it("provides the initial context to the one-time credential resolver", async () => {
	const signal = new AbortController().signal;
	expect(
		await resolveApiKeyOnce(ctx => {
			expect(ctx).toEqual({ lastChance: false, error: undefined, signal });
			return "minted";
		}, signal),
	).toBe("minted");
});

describe("isAuthRetryableError", () => {
	it.each([
		[new OAuthError("expired", { kind: "token-refresh", provider: "openai-codex" }), true],
		[new OAuthError("misconfigured", { kind: "configuration", provider: "openai-codex" }), false],
		[authError(), true],
		[usageLimitError(), true],
		[new ProviderHttpError("failure", 429, { code: "insufficient_quota" }), true],
		[new ProviderHttpError("failure", 429, { code: "rate_limit_error" }), false],
		[new ProviderHttpError("This request would exceed your account's rate limit.", 429), true],
		[new ProviderHttpError("429 too many requests", 429), false],
		["Error: 401 unauthorized", true],
		[invalidated, true],
		[new ProviderHttpError("You have run out of credits (type=personal-team-blocked:spending-limit)", 403), true],
		[denied(), true],
		["Error: 403 forbidden", true],
		[new Error("Error 403: deepseek/deepseek-v4-flash is only available via Cline product surfaces."), false],
		[authError(500), false],
		[new Error("network blip"), false],
		[undefined, false],
	] as const)("classifies %s as retryable: %s", (error, expected) => {
		expect(isAuthRetryableError(error)).toBe(expected);
	});
});

function keyAttempts(
	resolver: (ctx: ApiKeyResolveContext, index: number) => string | undefined,
	failures: Error[],
	options?: WithAuthOptions,
) {
	const keys: string[] = [];
	const contexts: ApiKeyResolveContext[] = [];
	const pending = withAuth(
		ctx => {
			contexts.push(ctx);
			return resolver(ctx, contexts.length - 1);
		},
		async key => {
			const error = failures[keys.length];
			keys.push(key);
			if (error) throw error;
			return key;
		},
		options,
	);
	return { keys, contexts, pending };
}

describe("withAuth", () => {
	it("returns a successful response once, and logs, when its onServed observer throws", async () => {
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const sent: string[] = [];
			const result = await withAuth(
				({ error }) => ({
					apiKey: error === undefined ? "key-one" : "key-two",
					onServed: () => {
						throw new ProviderHttpError("observer failed", 401);
					},
				}),
				async key => {
					sent.push(key);
					return "paid answer";
				},
			);
			expect(sent).toEqual(["key-one"]);
			expect(result).toBe("paid answer");
			expect(warn).toHaveBeenCalledTimes(1);
		} finally {
			warn.mockRestore();
		}
	});

	it("does not retry an unauthorized static key", async () => {
		const error = authError();
		let attempts = 0;
		await expect(
			withAuth("static", async () => {
				attempts++;
				throw error;
			}),
		).rejects.toBe(error);
		expect(attempts).toBe(1);
	});

	it("uses the configured missing-key message", async () => {
		await expect(withAuth(undefined, notAttempted, { missingKeyMessage: "no key for foo" })).rejects.toThrow(
			"no key for foo",
		);
	});

	it.each([
		["401", [authError(), authError(), authError()], [false, false, true, true]],
		["401 then quota", [authError(), usageLimitError(), usageLimitError()], [false, false, true, true]],
		["usage limits", [usageLimitError(), usageLimitError(), usageLimitError()], [false, true, true, true]],
		["403 denial", [denied(), denied(), denied()], [false, true, true, true]],
		["opaque 429", [opaque()], [false, true]],
		["OpenRouter daily quota", [openRouterQuota()], [false, true]],
		["revoked OAuth token", [revoked()], [false, false]],
	] as const)("refreshes or rotates through distinct siblings after %s", async (_, errors, expected) => {
		const { pending, keys, contexts } = keyAttempts((_ctx, index) => `k${index}`, [...errors]);
		expect(await pending).toBe(`k${errors.length}`);
		expect(keys).toEqual(expected.map((_, i) => `k${i}`));
		expect(contexts.map(ctx => ctx.lastChance)).toEqual([...expected]);
		expect(contexts.map(ctx => ctx.error)).toEqual([undefined, ...errors]);
	});

	it("distinguishes revoked token recovery from a 403 policy denial", () => {
		expect(refreshReasonFor(revoked())).toBe("auth-recovery");
		expect(refreshReasonFor(denied())).toBeUndefined();
	});

	it.each([authError, denied, usageLimitError])(
		"stops cyclic rotation and surfaces the last error for %p",
		async failure => {
			const errors = [failure(), failure()];
			const { pending, keys } = keyAttempts((_ctx, index) => `k${index % 2}`, errors);
			await expect(pending).rejects.toBe(errors[1]);
			expect(keys).toEqual(["k0", "k1"]);
		},
	);

	it("retains the exhausted key's reset when every rotated API key rejects authentication", async () => {
		const quota = usageLimitError();
		const { pending, keys } = keyAttempts((_ctx, index) => ["exhausted", "stale"][index], [quota, authError()]);
		await expect(pending).rejects.toBe(quota);
		expect(keys).toEqual(["exhausted", "stale"]);
	});

	it.each([concurrent(), new Error("network blip")])("leaves non-auth failure %s to the caller", async error => {
		const { pending, keys, contexts } = keyAttempts((_ctx, index) => `k${index}`, [error]);
		await expect(pending).rejects.toBe(error);
		expect(keys).toEqual(["k0"]);
		expect(contexts.map(ctx => ctx.lastChance)).toEqual([false]);
	});

	it("caps endlessly unique resolver retries", async () => {
		const errors = Array.from({ length: AUTH_RETRY_MAX_ATTEMPTS }, usageLimitError);
		const { pending, keys, contexts } = keyAttempts((_ctx, i) => `k${i}`, errors);
		await expect(pending).rejects.toBe(errors.at(-1));
		expect(keys).toHaveLength(AUTH_RETRY_MAX_ATTEMPTS);
		expect(contexts).toHaveLength(AUTH_RETRY_MAX_ATTEMPTS);
	});

	it("does not attempt a retry key resolved after abort", async () => {
		const controller = new AbortController();
		const original = usageLimitError();
		const { pending, keys } = keyAttempts(
			ctx => {
				if (ctx.error === undefined) return "k0";
				controller.abort();
				return "k1";
			},
			[original],
			{ signal: controller.signal },
		);
		await expect(pending).rejects.toBe(original);
		expect(keys).toEqual(["k0"]);
	});

	it.each([undefined, "k0"])("stops retrying after resolving %s", async next => {
		const original = authError();
		const { pending, keys } = keyAttempts(ctx => (ctx.error === undefined ? "k0" : next), [original]);
		await expect(pending).rejects.toBe(original);
		expect(keys).toEqual(["k0"]);
	});

	it("surfaces a thrown credential resolver instead of reporting a missing key", async () => {
		const cause = new Error("fetch failed: ECONNRESET");
		await expect(
			withAuth(
				async () => {
					throw cause;
				},
				async () => "never",
			),
		).rejects.toMatchObject({ name: "ConfigurationError", cause });
	});

	it("keeps a MissingApiKeyError thrown by the resolver", async () => {
		const missing = new MissingApiKeyError("openai");
		await expect(
			withAuth(
				async () => {
					throw missing;
				},
				async () => "never",
			),
		).rejects.toBe(missing);
	});

	it.each([undefined, ""])("reports a missing key when the resolver returns %j", async key => {
		await expect(withAuth(() => key, notAttempted)).rejects.toThrow(MissingApiKeyError);
	});

	it("keeps the original auth error when the resolver throws while rotating", async () => {
		const original = authError();
		const { pending, keys } = keyAttempts(
			ctx => {
				if (ctx.error === undefined) return "k0";
				throw new Error("broker unreachable");
			},
			[original],
		);
		await expect(pending).rejects.toBe(original);
		expect(keys).toEqual(["k0"]);
	});

	it("honors a custom isAuthError classifier", async () => {
		const keys: string[] = [];
		const result = await withAuth(
			ctx => (ctx.error === undefined ? "k0" : "k1"),
			async key => {
				keys.push(key);
				if (key === "k0") throw new Error("CUSTOM_RETRY");
				return "ok";
			},
			{ isAuthError: error => error instanceof Error && error.message === "CUSTOM_RETRY" },
		);
		expect(result).toBe("ok");
		expect(keys).toEqual(["k0", "k1"]);
	});
});

describe("withOAuthAccess", () => {
	function fakeStorage(tokens: { initial?: OAuthAccess; forced?: OAuthAccess[]; rotated?: OAuthAccess[] } = {}) {
		const calls: Array<boolean | undefined | "rotate"> = [];
		const targets: Array<{ apiKey?: string; credentialId?: number }> = [];
		let refreshed = 0;
		let rotation = 0;
		const storage: OAuthAccessSource = {
			oauth: {
				async access(_provider, _session, options) {
					calls.push(options?.forceRefresh);
					if (options?.forceRefresh) return tokens.forced?.[refreshed++];
					return rotation ? tokens.rotated?.[rotation - 1] : tokens.initial;
				},
			},
			limits: {
				async rotate(_provider, _session, options) {
					calls.push("rotate");
					targets.push({ apiKey: options?.apiKey, credentialId: options?.credentialId });
					return { switched: tokens.rotated?.[rotation++] !== undefined };
				},
			},
		};
		return { ...storage, calls, targets };
	}

	const access = (accessToken: string, credentialId?: number, extra?: Partial<OAuthAccess>): OAuthAccess => ({
		accessToken,
		credentialId,
		...extra,
	});
	const stale = access("stale", 7);
	const fresh = access("fresh", 7, { accountId: "account", projectId: "project" });
	const sibling = access("sibling", 8);
	const refreshError = () =>
		new OAuthError("token expired before request", { kind: "token-refresh", provider: "prov" });

	function attempt(storage: OAuthAccessSource, errors: Error[]) {
		const attempts: string[] = [];
		const pending = withOAuthAccess(storage, "prov", value => {
			const error = errors[attempts.length];
			attempts.push(value.accessToken);
			if (error) throw error;
			return Promise.resolve(value);
		});
		return { attempts, pending };
	}

	it("uses the seed for the initial attempt and skips the initial resolve", async () => {
		const storage = fakeStorage({ initial: access("t1") });
		const result = await withOAuthAccess(storage, "prov", async a => a.accessToken, {
			seed: access("seeded"),
		});
		expect(result).toBe("seeded");
		expect(storage.calls).toEqual([]);
	});

	it("refreshes a new bearer for the same credential without rotating and carries its identity", async () => {
		const storage = fakeStorage({ initial: stale, forced: [fresh], rotated: [sibling] });
		const { attempts, pending } = attempt(storage, [authError()]);
		expect(await pending).toMatchObject(fresh);
		expect(attempts).toEqual(["stale", "fresh"]);
		expect(storage.calls).toEqual([undefined, true]);
	});

	it("allows only one explicit token-refresh replay without rotating", async () => {
		const storage = fakeStorage({ initial: stale, forced: [fresh], rotated: [sibling] });
		const second = refreshError();
		const { attempts, pending } = attempt(storage, [refreshError(), second]);
		await expect(pending).rejects.toBe(second);
		expect(attempts).toEqual(["stale", "fresh"]);
		expect(storage.calls).toEqual([undefined, true]);
	});

	it("honors a token-refresh request after an earlier 401 refresh", async () => {
		const renewed = access("renewed", 7);
		const storage = fakeStorage({ initial: stale, forced: [fresh, renewed] });
		const { attempts, pending } = attempt(storage, [authError(), refreshError()]);
		expect(await pending).toBe(renewed);
		expect(attempts).toEqual(["stale", "fresh", "renewed"]);
		expect(storage.calls).toEqual([undefined, true, true]);
	});

	it("rotates across each distinct OAuth sibling on consecutive 401s", async () => {
		const last = access("last", 9);
		const storage = fakeStorage({ initial: stale, forced: [fresh], rotated: [sibling, last] });
		const { attempts, pending } = attempt(storage, [authError(), authError(), authError()]);
		expect(await pending).toBe(last);
		expect(attempts).toEqual(["stale", "fresh", "sibling", "last"]);
		expect(storage.calls).toEqual([undefined, true, "rotate", undefined, "rotate", undefined]);
	});

	it.each([invalidated, usageLimitError()])("passes the failed bearer to direct rotation after %s", async error => {
		const storage = fakeStorage({ initial: stale, rotated: [sibling] });
		const { attempts, pending } = attempt(storage, [error]);
		await expect(pending).resolves.toBe(sibling);
		expect(attempts).toEqual(["stale", "sibling"]);
		expect(storage.calls).toEqual([undefined, "rotate", undefined]);
		expect(storage.targets).toEqual([{ apiKey: "stale", credentialId: 7 }]);
	});

	it("retains the quota reset when a rotated OAuth sibling rejects authentication", async () => {
		const quota = usageLimitError();
		const { attempts, pending } = attempt(fakeStorage({ initial: stale, rotated: [sibling] }), [quota, authError()]);
		await expect(pending).rejects.toBe(quota);
		expect(attempts).toEqual(["stale", "sibling"]);
	});

	it("caps endlessly unique OAuth rotation attempts", async () => {
		const attempts: string[] = [];
		let nextCredential = 0;
		let rotateCalls = 0;
		let lastError: unknown;
		let caught: unknown;
		const storage: OAuthAccessSource = {
			oauth: {
				async access() {
					const credentialId = nextCredential++;
					return access(`token-${credentialId}`, credentialId);
				},
			},
			limits: {
				async rotate() {
					rotateCalls += 1;
					return { switched: true };
				},
			},
		};

		try {
			await withOAuthAccess(storage, "prov", async a => {
				attempts.push(a.accessToken);
				lastError = usageLimitError();
				throw lastError;
			});
		} catch (error) {
			caught = error;
		}

		expect(caught).toBe(lastError);
		expect(attempts).toHaveLength(AUTH_RETRY_MAX_ATTEMPTS);
		expect(rotateCalls).toBe(AUTH_RETRY_MAX_ATTEMPTS - 1);
	});

	it("propagates non-auth errors immediately and surfaces the last auth error when exhausted", async () => {
		for (const error of [new Error("syntax error"), authError()]) {
			const { pending, attempts } = attempt(fakeStorage({ initial: stale }), [error]);
			await expect(pending).rejects.toBe(error);
			expect(attempts).toEqual(["stale"]);
		}
	});

	it("throws the missing-access message when no credential resolves", async () => {
		await expect(
			withOAuthAccess(fakeStorage({}), "prov", async () => "never", {
				missingAccessMessage: "no codex account",
			}),
		).rejects.toThrow("no codex account");
	});
});
