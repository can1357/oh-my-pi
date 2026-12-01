import { describe, expect, it, vi } from "bun:test";
import { mergeRefreshedCredential } from "../src/auth/refresh";
import { mergeRefreshedUsageCredential } from "../src/auth/usage";
import { buildUsageCredential } from "../src/auth/usage-cache";
import { attachFactoryDroidRegion } from "../src/registry/oauth/factory-droid";
import type { OAuthCredentials } from "../src/registry/oauth/types";
import { getProviderDefinition } from "../src/registry/registry";
import type { FetchImpl } from "../src/types";

const IDENTITY_REFUSED = /Factory identity check failed \(401\).*User not affiliated with an organization/;
const DEVICE_AUTH = {
	device_code: "device-1",
	user_code: "ABCD-EFGH",
	verification_uri: "https://auth.factory.ai/device",
	verification_uri_complete: "https://auth.factory.ai/device?user_code=ABCD-EFGH",
	expires_in: 300,
	interval: 0.05,
};

/** Runs `run` with global fetch routed to `fetchImpl` (the refresh path uses global fetch). */
async function withGlobalFetch<T>(fetchImpl: FetchImpl, run: () => Promise<T>): Promise<T> {
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign((input: string | URL | Request, init?: RequestInit) => fetchImpl(input, init), {
			preconnect: fetch.preconnect,
		}),
	);
	try {
		return await run();
	} finally {
		spy.mockRestore();
	}
}

async function login(fetchImpl: FetchImpl, signal?: AbortSignal): Promise<OAuthCredentials> {
	const result = await withGlobalFetch(fetchImpl, async () =>
		getProviderDefinition("factory-droid")?.login?.({ fetch: fetchImpl, signal }),
	);
	if (!result || typeof result === "string") throw new Error("Factory Droid login is unavailable");
	return result;
}

function refresh(refreshToken: string, fetchImpl: FetchImpl, stored: Partial<OAuthCredentials> = {}) {
	const refreshFn = getProviderDefinition("factory-droid")?.refreshToken;
	if (!refreshFn) throw new Error("Factory Droid refresh is unavailable");
	return withGlobalFetch(fetchImpl, () =>
		refreshFn({ access: "previous", refresh: refreshToken, expires: 0, ...stored }),
	);
}

function makeJwt(claims: Record<string, unknown>, ttlSeconds: number | null = 3600): string {
	const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const exp = ttlSeconds === null ? {} : { exp: Math.floor(Date.now() / 1000) + ttlSeconds };
	return `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ ...claims, ...exp })}.sig`;
}

function jsonResponse(status: number, body: unknown): Response {
	return Response.json(body, { status });
}

/** Device-flow backend: answers the device code, whoami with `whoami`, and the token grant with `token`. */
function deviceBackend(whoami: () => Response, token: Record<string, unknown>, urls: string[] = []): FetchImpl {
	return async url => {
		urls.push(String(url));
		if (String(url).endsWith("/authorize/device")) return jsonResponse(200, DEVICE_AUTH);
		if (String(url).endsWith("/api/cli/whoami")) return whoami();
		return jsonResponse(200, token);
	};
}

type Scope = Pick<OAuthCredentials, "orgId" | "orgName" | "activeOrganizationId" | "region" | "inferenceRegion">;
const scopeOf = ({ orgId, orgName, activeOrganizationId, region, inferenceRegion }: Scope): Scope => ({
	orgId,
	orgName,
	activeOrganizationId,
	region,
	inferenceRegion,
});
const cleared = { orgId: undefined, orgName: undefined, region: undefined, inferenceRegion: undefined };

describe("Factory Droid stored region", () => {
	const storedScope = {
		orgId: "factory-org",
		orgName: "Factory Org",
		activeOrganizationId: "workos-org",
		region: "eu",
		inferenceRegion: "us" as const,
	};
	const stored = { type: "oauth" as const, access: "old", refresh: "old-refresh", expires: 1, ...storedScope };
	const tokens = { access: "new", refresh: "new-refresh", expires: 2 };

	it.each<{ name: string; refreshed: OAuthCredentials; expected: Scope }>([
		{
			name: "keeps stored scope when the refresh carries no identity (failed whoami)",
			refreshed: tokens,
			expected: storedScope,
		},
		{
			name: "lets refreshed residency win within the same organization",
			refreshed: { ...tokens, orgId: "factory-org", region: "global" },
			expected: { ...storedScope, region: "global" },
		},
		{
			name: "clears stored scope when the WorkOS organization changes",
			refreshed: { ...tokens, activeOrganizationId: "workos-new" },
			expected: { ...cleared, activeOrganizationId: "workos-new" },
		},
		{
			name: "clears stored scope but keeps the WorkOS selection when the Factory org changes",
			refreshed: { ...tokens, orgId: "factory-new" },
			expected: { ...cleared, orgId: "factory-new", activeOrganizationId: "workos-org" },
		},
	])("$name on stored and usage-path refresh", ({ refreshed, expected }) => {
		const merged = mergeRefreshedCredential(stored, refreshed);
		expect(merged).toMatchObject({ access: "new", refresh: "new-refresh", expires: 2 });
		expect(scopeOf(merged)).toEqual(expected);
		const usage = mergeRefreshedUsageCredential(buildUsageCredential(stored), refreshed);
		expect(usage).toMatchObject({ accessToken: "new", refreshToken: "new-refresh", expiresAt: 2 });
		expect(scopeOf(usage)).toEqual(expected);
	});

	it("resolves canonical whoami identity independently of WorkOS organization and residency", async () => {
		const credentials = await attachFactoryDroidRegion(
			{ access: "new", refresh: "refresh", expires: 1, orgId: "jwt-org" },
			{
				provider: "factory-droid",
				phase: "login",
				raw: { refresh_token: "refresh", organization_id: "workos-org" },
				fetch: async () => jsonResponse(200, { orgId: "canonical-org", region: "global", inferenceRegion: "us" }),
			},
		);
		expect(scopeOf(credentials)).toEqual({
			orgId: "canonical-org",
			orgName: undefined,
			activeOrganizationId: "workos-org",
			region: "global",
			inferenceRegion: "us",
		});
	});

	// whoami fails (503) on each refresh; the request target and surviving scope depend on what changed.
	it.each([
		{
			name: "does not carry stored scope into a newly selected organization",
			workosOrg: "workos-new",
			url: "https://api.factory.ai/api/cli/whoami",
			expected: { ...cleared, activeOrganizationId: "workos-new" },
		},
		{
			name: "uses stored residency for same-org reconciliation and retains inference scope",
			workosOrg: "workos-org",
			url: "https://api.eu.factory.ai/api/cli/whoami",
			header: "factory-org",
			expected: { ...storedScope, orgName: undefined },
		},
		{
			name: "binds a changed Factory org claim to the refreshed bearer within the same WorkOS org",
			orgClaim: "factory-new",
			workosOrg: "workos-org",
			url: "https://api.factory.ai/api/cli/whoami",
			header: "factory-new",
			expected: { ...cleared, orgId: "factory-new", activeOrganizationId: "workos-org" },
		},
	])("$name when whoami fails", async ({ orgClaim, workosOrg, url, header, expected }) => {
		const requests: Array<[string, string | null]> = [];
		const refreshed = await attachFactoryDroidRegion(
			{ access: "new", refresh: "new", expires: 1, ...(orgClaim ? { orgId: orgClaim } : {}) },
			{
				provider: "factory-droid",
				phase: "refresh",
				stored: { access: "old", refresh: "old", expires: 0, ...storedScope, orgName: undefined },
				raw: { refresh_token: "new", organization_id: workosOrg },
				fetch: async (target, init) => {
					requests.push([String(target), new Headers(init?.headers).get("x-factory-org-id")]);
					return jsonResponse(503, {});
				},
			},
		);
		expect(requests[0][0]).toBe(url);
		if (header) expect(requests[0][1]).toBe(header);
		expect(scopeOf(refreshed)).toEqual(expected);
	});
});

describe("Factory Droid OAuth", () => {
	it("maps the device-flow token and extended whoami residency into credentials", async () => {
		const access = makeJwt({ sub: "user_123", email: "dev@example.com", external_org_id: "org-ext-1" });
		const urls: string[] = [];
		const seen: { extended?: string | null } = {};
		const backend = deviceBackend(
			() => jsonResponse(200, { region: "eu" }),
			{ access_token: access, refresh_token: "refresh-1" },
			urls,
		);
		const credentials = await login(async (url, init) => {
			if (String(url).endsWith("/api/cli/whoami"))
				seen.extended = new Headers(init?.headers).get("x-factory-whoami-extended");
			return backend(url, init);
		});
		expect(credentials).toMatchObject({
			refresh: "refresh-1",
			access,
			email: "dev@example.com",
			accountId: "user_123",
			orgId: "org-ext-1",
			// whoami runs against the default host and captures the account residency region.
			region: "eu",
		});
		expect(credentials.expires).toBeGreaterThan(Date.now());
		expect(urls[2]).toBe("https://api.factory.ai/api/cli/whoami");
		expect(seen.extended).toBe("true");
	});

	// An org-less token logs in only if whoami resolves its organization.
	it.each<{ whoami: [number, unknown]; outcome: string | RegExp | Record<string, string> }>([
		{ whoami: [401, { detail: "User not affiliated with an organization" }], outcome: IDENTITY_REFUSED },
		{ whoami: [200, {}], outcome: "Factory login did not resolve an organization" },
		{ whoami: [200, { orgId: "factory-org", region: "eu" }], outcome: { orgId: "factory-org", region: "eu" } },
	])("resolves an org-less login when whoami answers $whoami", async ({ whoami, outcome }) => {
		const token = { access_token: makeJwt({ sub: "user_1" }), refresh_token: "refresh-1" };
		const pending = login(deviceBackend(() => jsonResponse(...whoami), token));
		if (typeof outcome === "string" || outcome instanceof RegExp) await expect(pending).rejects.toThrow(outcome);
		else expect(await pending).toMatchObject(outcome);
	});

	it("rejects a device token response without a refresh grant", async () => {
		const urls: string[] = [];
		const backend = deviceBackend(
			() => jsonResponse(200, { region: "eu" }),
			{ access_token: makeJwt({ sub: "user_1" }) },
			urls,
		);
		await expect(login(backend)).rejects.toThrow(/missing refresh token/);
		expect(urls.some(url => url.endsWith("/api/cli/whoami"))).toBe(false);
	});

	it("aborts the in-flight poll at the device-code deadline without cancelling the caller", async () => {
		const caller = new AbortController();
		let pollSignal: AbortSignal | undefined;
		const fetchImpl: FetchImpl = async (url, init) => {
			if (String(url).endsWith("/authorize/device")) return jsonResponse(200, { ...DEVICE_AUTH, expires_in: 0.05 });
			pollSignal = init?.signal ?? undefined;
			const pending = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => pending.reject(init.signal?.reason), { once: true });
			return pending.promise;
		};
		await expect(login(fetchImpl, caller.signal)).rejects.toThrow("Device flow timed out");
		expect(pollSignal?.aborted).toBe(true);
		expect(caller.signal.aborted).toBe(false);
	});

	it("refreshes via the WorkOS refresh_token grant and maps the user payload", async () => {
		const access = makeJwt({ sub: "user_9", external_org_id: "factory-org-9" }, 7200);
		const calls: Array<{ url: string; body: string; authorization: string | null }> = [];
		const credentials = await refresh("refresh-old", async (url, init) => {
			calls.push({
				url: String(url),
				body: String(init?.body ?? ""),
				authorization: new Headers(init?.headers).get("authorization"),
			});
			if (String(url).endsWith("/api/cli/whoami")) return jsonResponse(200, { region: "eu" });
			return jsonResponse(200, {
				access_token: access,
				refresh_token: "refresh-rotated",
				user: { id: "user_9", email: "rotated@example.com" },
				organization_id: "org-9",
			});
		});
		expect(calls[0].url).toBe("https://api.workos.com/user_management/authenticate");
		expect(calls[0].body).toContain("grant_type=refresh_token");
		expect(calls[0].body).toContain("refresh_token=refresh-old");
		expect(credentials).toMatchObject({
			refresh: "refresh-rotated",
			email: "rotated@example.com",
			orgId: "factory-org-9",
			region: "eu",
		});
		// Refresh re-reads whoami with the rotated access token (mirrors the CLI).
		expect(calls[1]).toMatchObject({
			url: "https://api.factory.ai/api/cli/whoami",
			authorization: `Bearer ${access}`,
		});
	});

	it("uses JWT identity only when the WorkOS user is absent and falls back to one-day expiry", async () => {
		const access = makeJwt({ sub: "jwt-user", email: "jwt@example.test", external_org_id: "factory-org" }, null);
		const beforeRefresh = Date.now();
		const credentials = await refresh(
			"old",
			deviceBackend(() => jsonResponse(200, {}), { access_token: access, refresh_token: "rotated" }),
		);
		expect(credentials).toMatchObject({ accountId: "jwt-user", email: "jwt@example.test", orgId: "factory-org" });
		expect(credentials.expires).toBeGreaterThanOrEqual(beforeRefresh + 86_400_000);
		expect(credentials.expires).toBeLessThanOrEqual(Date.now() + 86_400_000);
	});

	it("never treats WorkOS organization_id as a Factory external org", async () => {
		const token = {
			access_token: makeJwt({ sub: "user_9" }, 7200),
			refresh_token: "new",
			organization_id: "org_internal",
		};
		const credentials = await refresh(
			"old",
			deviceBackend(() => jsonResponse(200, {}), token),
		);
		expect(credentials.orgId).toBeUndefined();
	});
});

describe("Factory Droid organization lookup", () => {
	const unscoped = makeJwt({ sub: "user_1" });
	const scoped = makeJwt({ sub: "user_1", external_org_id: "factory-org" });
	// A scoped grant that still comes back without the Factory org claim.
	const scopedNoClaim = makeJwt({ sub: "user_1", org_id: "org_workos" });
	const scopedCredentials = {
		access: scoped,
		refresh: "refresh-scoped",
		orgId: "factory-org",
		activeOrganizationId: "org_workos",
	};

	interface BackendOptions {
		scopedAccess?: string;
		scopedGrantStatus?: number;
		unscopedWhoamiOrg?: string;
		rejectScoped?: boolean;
	}

	/** WorkOS hands out an org-scoped bearer only when the grant names a WorkOS organization. */
	function factoryBackend(workosOrgIds: string[], options: BackendOptions = {}) {
		const calls: Array<{
			url: string;
			body: URLSearchParams;
			authorization: string | null;
			factoryOrg: string | null;
		}> = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			const body = new URLSearchParams(String(init?.body ?? ""));
			const authorization = headers.get("authorization");
			calls.push({ url, body, authorization, factoryOrg: headers.get("x-factory-org-id") });
			if (url.endsWith("/authorize/device")) return jsonResponse(200, DEVICE_AUTH);
			if (url.endsWith("/api/cli/org")) return jsonResponse(200, { workosOrgIds });
			if (url.endsWith("/api/cli/whoami")) {
				if (authorization === `Bearer ${scoped}` && !options.rejectScoped) {
					return jsonResponse(200, { orgId: "factory-org", region: "eu" });
				}
				if (authorization === `Bearer ${unscoped}` && options.unscopedWhoamiOrg) {
					return jsonResponse(200, { orgId: options.unscopedWhoamiOrg });
				}
				return jsonResponse(401, { detail: "User not affiliated with an organization" });
			}
			const organization = body.get("organization_id");
			if (!organization) return jsonResponse(200, { access_token: unscoped, refresh_token: "refresh-unscoped" });
			if (options.scopedGrantStatus) return jsonResponse(options.scopedGrantStatus, { error: "invalid_grant" });
			return jsonResponse(200, {
				access_token: options.scopedAccess ?? scoped,
				refresh_token: "refresh-scoped",
				organization_id: organization,
			});
		};
		return {
			calls,
			fetchImpl,
			counts: () => ({
				lookups: calls.filter(call => call.url.endsWith("/api/cli/org")).length,
				scopedGrants: calls.filter(call => call.body.has("organization_id")).length,
			}),
		};
	}

	it("scopes an org-less login to the account's WorkOS organization", async () => {
		const { calls, fetchImpl } = factoryBackend(["org_workos"]);
		const credentials = await login(fetchImpl);
		expect(calls.find(call => call.url.endsWith("/api/cli/org"))?.authorization).toBe(`Bearer ${unscoped}`);
		const grant = calls.find(call => call.body.get("grant_type") === "refresh_token");
		expect(grant?.body.get("refresh_token")).toBe("refresh-unscoped");
		expect(grant?.body.get("organization_id")).toBe("org_workos");
		expect(credentials).toMatchObject({ ...scopedCredentials, region: "eu" });
		// The WorkOS id scopes the grant only; Factory requests carry the Factory org.
		expect(calls.some(call => call.factoryOrg === "org_workos")).toBe(false);
	});

	it.each([
		{ name: "an org-less refresh, keeping the rotated scoped refresh token", stored: {} },
		{
			name: "a refresh whose stored credential carries an org the new bearer lacks",
			stored: { orgId: "factory-old" },
		},
	])("scopes $name", async ({ stored }) => {
		const backend = factoryBackend(["org_workos"]);
		const credentials = await refresh("refresh-old", backend.fetchImpl, stored);
		expect(backend.counts()).toEqual({ lookups: 1, scopedGrants: 1 });
		expect(credentials).toMatchObject(scopedCredentials);
	});

	it.each<{ name: string; workosOrgIds: string[]; options?: BackendOptions; scopedGrants: number }>([
		{ name: "the account has no organization", workosOrgIds: [], scopedGrants: 0 },
		{
			name: "the scoped grant fails",
			workosOrgIds: ["org_workos"],
			options: { scopedGrantStatus: 400 },
			scopedGrants: 1,
		},
		{
			name: "the scoped token still has no organization",
			workosOrgIds: ["org_workos"],
			options: { scopedAccess: scopedNoClaim },
			scopedGrants: 1,
		},
		{
			name: "Factory still refuses the scoped bearer",
			workosOrgIds: ["org_workos"],
			options: { rejectScoped: true },
			scopedGrants: 1,
		},
	])(
		"keeps Factory's organization refusal, looking up and scoping once, when $name",
		async ({ workosOrgIds, options, scopedGrants }) => {
			const backend = factoryBackend(workosOrgIds, options);
			await expect(login(backend.fetchImpl)).rejects.toThrow(IDENTITY_REFUSED);
			expect(backend.counts()).toEqual({ lookups: 1, scopedGrants });
		},
	);

	it("skips the lookup when whoami resolves the org-less token's organization", async () => {
		const backend = factoryBackend(["org_workos"], { unscopedWhoamiOrg: "factory-org" });
		expect(await login(backend.fetchImpl)).toMatchObject({ access: unscoped, orgId: "factory-org" });
		expect(backend.counts()).toEqual({ lookups: 0, scopedGrants: 0 });
	});

	it("does not look up the organization when the token already carries one", async () => {
		const backend = factoryBackend(["org_workos"]);
		const credentials = await refresh("refresh-old", async (input, init) =>
			String(input).endsWith("/authenticate")
				? jsonResponse(200, { access_token: scoped, refresh_token: "refresh-scoped" })
				: backend.fetchImpl(input, init),
		);
		expect(credentials.orgId).toBe("factory-org");
		expect(backend.counts().lookups).toBe(0);
	});

	it("gives each Factory request its own 15 s deadline", async () => {
		const backend = factoryBackend(["org_workos"]);
		// Deadlines handed out so far, in order; the test expires them by hand.
		const deadlines: AbortController[] = [];
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			const controller = new AbortController();
			deadlines.push(controller);
			return controller.signal;
		});
		let lookup: { earlier?: boolean; own?: boolean; deadlines: number } | undefined;
		let deadlinesAtWhoami = 0;
		const fetchImpl: FetchImpl = async (input, init) => {
			if (String(input).endsWith("/api/cli/whoami") && !deadlinesAtWhoami) deadlinesAtWhoami = deadlines.length;
			if (String(input).endsWith("/api/cli/org") && !lookup) {
				// whoami already answered; its deadline expiring must not cut the lookup short.
				for (const deadline of deadlines.slice(0, -1)) deadline.abort();
				lookup = { earlier: init?.signal?.aborted, deadlines: deadlines.length };
				deadlines.at(-1)?.abort();
				lookup.own = init?.signal?.aborted;
			}
			return backend.fetchImpl(input, init);
		};
		try {
			await login(fetchImpl).catch(() => {});
		} finally {
			timeoutSpy.mockRestore();
		}
		// The lookup got a deadline of its own after whoami's.
		expect(lookup?.deadlines).toBeGreaterThan(deadlinesAtWhoami);
		expect(lookup).toMatchObject({ earlier: false, own: true });
	});

	it("keeps the login email when the scoped refresh omits the user", async () => {
		const backend = factoryBackend(["org_workos"]);
		const credentials = await login(async (input, init) => {
			const response = await backend.fetchImpl(input, init);
			const body = new URLSearchParams(String(init?.body ?? ""));
			if (String(input).endsWith("/authenticate") && !body.has("organization_id")) {
				const tokens = (await response.json()) as Record<string, unknown>;
				return jsonResponse(200, { ...tokens, user: { id: "user_1", email: "dev@example.com" } });
			}
			return response;
		});
		expect(credentials).toMatchObject({ access: scoped, orgId: "factory-org", email: "dev@example.com" });
	});
});
