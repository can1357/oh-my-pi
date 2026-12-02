import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { type AuthAccountPolicies, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";

const EMAIL = "dev@example.com";
const POLICIES = [{ provider: "cursor", account: { email: EMAIL }, priority: -1 }] satisfies AuthAccountPolicies;
const GET_ME_URL = "https://api2.cursor.sh/aiserver.v1.DashboardService/GetMe";

function cursorAccessToken(label: string): string {
	const claims = { sub: "github|user_1", exp: Math.floor(Date.now() / 1000) + 86_400, label };
	const payload = btoa(JSON.stringify(claims)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
	return `header.${payload}.signature`;
}

/** Cursor's session renewal: `renewed` for the IDE's refresh grant on `session`; every other session is signed out. */
function renewCursorSession(init: RequestInit | undefined, session: string | undefined, renewed: string): Response {
	const body = JSON.parse(String(init?.body));
	if (
		body.grant_type === "refresh_token" &&
		body.client_id === "KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB" &&
		body.refresh_token === session
	) {
		return Response.json({ access_token: renewed, id_token: "", shouldLogout: false });
	}
	return Response.json({ access_token: "", id_token: "", shouldLogout: true });
}

/** Answer Cursor's login poll with `access`, renew `session` into `access`, and answer its profile with the account email. */
function stubCursor(access: string, session?: string): void {
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		if (url === GET_ME_URL) return Response.json({ authId: "github|user_1", email: EMAIL });
		if (url.startsWith("https://api2.cursor.sh/auth/poll?")) {
			return Response.json({ accessToken: access, refreshToken: access });
		}
		if (url === "https://api2.cursor.sh/oauth/token") return renewCursorSession(init, session, access);
		throw new Error(`unexpected request: ${url}`);
	}) as typeof fetch);
}

let savedAccessToken: string | undefined;
let store: SqliteAuthCredentialStore;
const storages: AuthStorage[] = [];

beforeEach(() => {
	// An ambient token must not mask the stored row during keys.get().
	savedAccessToken = Bun.env.CURSOR_ACCESS_TOKEN;
	delete Bun.env.CURSOR_ACCESS_TOKEN;
	store = new SqliteAuthCredentialStore(new Database(":memory:"));
});

afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
	store.close();
	if (savedAccessToken === undefined) delete Bun.env.CURSOR_ACCESS_TOKEN;
	else Bun.env.CURSOR_ACCESS_TOKEN = savedAccessToken;
	vi.restoreAllMocks();
});

async function storage(policies?: AuthAccountPolicies) {
	const auth = new AuthStorage(store, { accountPolicies: policies });
	storages.push(auth);
	await auth.credentials.reload();
	return auth;
}

async function expiredSession({ email, label = "stale" }: { email?: string; label?: string } = {}) {
	const stale = cursorAccessToken(label);
	await store.upsertAuthCredential("cursor", {
		type: "oauth",
		access: stale,
		refresh: stale,
		expires: Date.now() - 1,
		email,
	});
	return { stale, fresh: cursorAccessToken("fresh"), auth: await storage() };
}

const savedCredentials = () => store.listAuthCredentials("cursor").map(row => row.credential);

describe("Cursor account email", () => {
	test("a Cursor login stores the email an account policy selects", async () => {
		const auth = await storage(POLICIES);
		vi.spyOn(Bun, "sleep").mockResolvedValue(undefined);
		stubCursor(cursorAccessToken("login"));
		await auth.oauth.login("cursor", { onAuth() {}, onPrompt: async () => "" });
		expect(auth.oauth.accounts("cursor").map(account => account.email)).toEqual([EMAIL]);
	});

	test("a Cursor login stored without an email gains it at the next token refresh", async () => {
		const { auth, stale, fresh } = await expiredSession();
		stubCursor(fresh, stale);
		expect(await auth.keys.get("cursor", "session")).toBe(fresh);
		const restarted = await storage(POLICIES);
		expect(restarted.oauth.accounts("cursor").map(account => account.email)).toEqual([EMAIL]);
	});

	test("a stalled profile lookup still keeps the tokens a refresh minted", async () => {
		const { auth, stale, fresh } = await expiredSession();
		const deadline = new AbortController();
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === "https://api2.cursor.sh/oauth/token") return renewCursorSession(init, stale, fresh);
			if (url !== GET_ME_URL) throw new Error(`unexpected request: ${url}`);
			const { promise, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
			deadline.abort();
			return promise;
		}) as typeof fetch);
		expect(await auth.keys.get("cursor", "session")).toBe(fresh);
	});
});

describe("Cursor session refresh", () => {
	test.each([false, true])("keeps the correct refresh token after renewal (rotated=%j)", async rotate => {
		const { auth, stale, fresh } = await expiredSession({ email: EMAIL });
		const refresh = rotate ? cursorAccessToken("rotated") : stale;
		if (rotate) {
			vi.spyOn(globalThis, "fetch").mockResolvedValue(
				Response.json({ access_token: fresh, refresh_token: refresh, shouldLogout: false }),
			);
		} else stubCursor(fresh, stale);
		expect(await auth.keys.get("cursor", "session")).toBe(fresh);
		expect(savedCredentials()).toMatchObject([{ type: "oauth", access: fresh, refresh }]);
	});

	test("a session Cursor signs out is disabled instead of stored without a token", async () => {
		const { auth, fresh } = await expiredSession({ email: EMAIL, label: "ended" });
		stubCursor(fresh);
		expect(await auth.keys.get("cursor", "session")).toBeUndefined();
		expect(savedCredentials()).toEqual([]);
		const causes = (await store.listDisabledCredentials("cursor")).map(row => row.cause);
		expect(causes).toEqual([expect.stringContaining("run /login cursor again")]);
	});

	test("a renewal that returns no token keeps the stored session active", async () => {
		const { auth, stale } = await expiredSession({ email: EMAIL });
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({ access_token: "", id_token: "", shouldLogout: false }),
		);
		expect(await auth.keys.get("cursor", "session")).toBeUndefined();
		expect(savedCredentials()).toMatchObject([{ type: "oauth", access: stale, refresh: stale }]);
		expect(await store.listDisabledCredentials("cursor")).toEqual([]);
	});
});
