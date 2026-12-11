import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Buffer } from "node:buffer";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { __resetVertexTokenCache, getVertexAccessToken, userAdcPath } from "../../src/providers/google-auth";
import type { FetchImpl } from "../../src/types";

const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";

/** Generate a real RS256 private key so signJwtRs256 / pemToPkcs8 run for real. */
async function generateServiceAccountPem(): Promise<string> {
	const keyPair = (await globalThis.crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const pkcs8 = new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", keyPair.privateKey));
	const body = (
		Buffer.from(pkcs8)
			.toString("base64")
			.match(/.{1,64}/g) ?? []
	).join("\n");
	return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
}

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const STS_URL = "https://sts.googleapis.com/v1/oauthtoken";
const ENV_KEYS = [
	"APPDATA",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"GOOGLE_CLOUD_ACCESS_TOKEN",
	"CLOUDSDK_AUTH_ACCESS_TOKEN",
];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

interface Call {
	url: string;
	init?: RequestInit;
}

/** Records every request and answers it with `route`. */
function recordingFetch(route: (url: string, init?: RequestInit) => Response): { fetch: FetchImpl; calls: Call[] } {
	const calls: Call[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		calls.push({ url, init });
		return route(url, init);
	};
	return { fetch, calls };
}

let tmpDir: string;
let originalEnv: Record<string, string | undefined>;

beforeEach(async () => {
	__resetVertexTokenCache();
	originalEnv = Object.fromEntries(ENV_KEYS.map(key => [key, Bun.env[key]]));
	for (const key of ENV_KEYS) delete Bun.env[key];
	tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-vertex-adc-"));
});

afterEach(async () => {
	__resetVertexTokenCache();
	for (const key of ENV_KEYS) {
		const original = originalEnv[key];
		if (original === undefined) delete Bun.env[key];
		else Bun.env[key] = original;
	}
	await fs.rm(tmpDir, { recursive: true, force: true });
});

/** Writes `credentials` as the ADC file GOOGLE_APPLICATION_CREDENTIALS points at. */
async function writeAdc(credentials: Record<string, unknown>): Promise<void> {
	const adcPath = path.join(tmpDir, "adc.json");
	await Bun.write(adcPath, JSON.stringify(credentials));
	Bun.env.GOOGLE_APPLICATION_CREDENTIALS = adcPath;
}

const authorizedUser = {
	type: "authorized_user",
	client_id: "client-id",
	client_secret: "client-secret",
	refresh_token: "refresh-token",
};
const workforceAdc = (refreshToken: string) => ({
	type: "external_account_authorized_user",
	client_id: "workforce-client",
	client_secret: "workforce-secret",
	refresh_token: refreshToken,
	token_url: STS_URL,
});

describe("getVertexAccessToken impersonated_service_account ADC", () => {
	it("rejects a malformed service_account_impersonation_url before any network call", async () => {
		await writeAdc({
			type: "impersonated_service_account",
			// Missing the trailing ":generateAccessToken" the principal parser requires.
			service_account_impersonation_url:
				"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/target@project.iam.gserviceaccount.com",
			source_credentials: authorizedUser,
		});
		const { fetch, calls } = recordingFetch(() => new Response("{}"));

		// The principal is parsed before the source exchange, so a bad URL fails up front.
		await expect(getVertexAccessToken({ fetch })).rejects.toBeInstanceOf(RangeError);
		expect(calls).toEqual([]);
	});

	it("signs an RS256 JWT for a service_account source and reconstructs the IAM URL", async () => {
		await writeAdc({
			type: "impersonated_service_account",
			// Non-canonical project segment proves the request URL is rebuilt, not echoed.
			service_account_impersonation_url:
				"https://iamcredentials.googleapis.com/v1/projects/explicit-proj/serviceAccounts/target@project.iam.gserviceaccount.com:generateAccessToken",
			source_credentials: {
				type: "service_account",
				client_email: "source@project.iam.gserviceaccount.com",
				private_key: await generateServiceAccountPem(),
				private_key_id: "key-1",
			},
			// delegates intentionally omitted — the IAM body must default to [].
		});
		const { fetch, calls } = recordingFetch(url => {
			if (url === TOKEN_URL) return json({ access_token: "sa-source-token", expires_in: 3600 });
			if (url.startsWith("https://iamcredentials.googleapis.com/")) {
				return json({
					accessToken: "impersonated-token",
					expireTime: new Date(Date.now() + 3_600_000).toISOString(),
				});
			}
			return new Response("unexpected", { status: 404 });
		});

		expect(await getVertexAccessToken({ fetch })).toBe("impersonated-token");
		expect(calls.map(c => c.url)).toEqual([
			TOKEN_URL,
			"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/target@project.iam.gserviceaccount.com:generateAccessToken",
		]);
		// Source credential is exchanged via a signed JWT bearer assertion, not a refresh grant.
		const sourceBody = new URLSearchParams(String(calls[0].init?.body));
		expect(sourceBody.get("grant_type")).toBe(JWT_BEARER_GRANT);
		expect((sourceBody.get("assertion") ?? "").split(".")).toHaveLength(3);
		// The IAM call carries the source-derived bearer token and defaults delegates to [].
		expect(new Headers(calls[1].init?.headers).get("Authorization")).toBe("Bearer sa-source-token");
		expect(JSON.parse(String(calls[1].init?.body))).toEqual({
			delegates: [],
			scope: [CLOUD_PLATFORM_SCOPE],
			lifetime: "3600s",
		});
	});
});

describe("gcloud user ADC location", () => {
	it("resolves under %APPDATA%\\gcloud on win32 and ~/.config/gcloud elsewhere", () => {
		expect(userAdcPath("win32", "C:\\Users\\me\\AppData\\Roaming")).toBe(
			path.join("C:\\Users\\me\\AppData\\Roaming", "gcloud", "application_default_credentials.json"),
		);
		expect(userAdcPath("linux", "C:\\ignored")).toBe(
			path.join(os.homedir(), ".config", "gcloud", "application_default_credentials.json"),
		);
	});

	it.skipIf(process.platform !== "win32")(
		"exchanges the refresh token from %APPDATA% gcloud ADC on Windows",
		async () => {
			Bun.env.APPDATA = tmpDir;
			await Bun.write(
				path.join(tmpDir, "gcloud", "application_default_credentials.json"),
				JSON.stringify(authorizedUser),
			);
			const { fetch, calls } = recordingFetch(url =>
				url === TOKEN_URL
					? json({ access_token: "user-adc-token", expires_in: 3600 })
					: new Response("not found", { status: 404 }),
			);

			expect(await getVertexAccessToken({ fetch })).toBe("user-adc-token");
			const tokenCalls = calls.filter(call => call.url === TOKEN_URL);
			expect(tokenCalls).toHaveLength(1);
			const body = new URLSearchParams(String(tokenCalls[0].init?.body));
			expect(body.get("grant_type")).toBe("refresh_token");
			expect(body.get("refresh_token")).toBe("refresh-token");
		},
	);
});

describe("Workforce Identity Federation ADC", () => {
	it("refreshes external_account_authorized_user credentials at STS with Basic authentication", async () => {
		await writeAdc(workforceAdc("workforce-refresh"));
		const { fetch, calls } = recordingFetch(url =>
			url === STS_URL
				? json({ access_token: "workforce-access", expires_in: 3600 })
				: new Response("invalid_grant", { status: 400 }),
		);

		expect(await getVertexAccessToken({ fetch })).toBe("workforce-access");
		expect(calls.map(call => call.url)).toEqual([STS_URL]);
		expect(new Headers(calls[0].init?.headers).get("Authorization")).toBe(
			`Basic ${Buffer.from("workforce-client:workforce-secret").toString("base64")}`,
		);
		expect(new URLSearchParams(String(calls[0].init?.body)).toString()).toBe(
			"grant_type=refresh_token&refresh_token=workforce-refresh",
		);
	});

	it("uses a rotated refresh token returned by STS for the next refresh", async () => {
		await writeAdc(workforceAdc("file-refresh"));
		const sent = (init?: RequestInit) => new URLSearchParams(String(init?.body)).get("refresh_token");
		const { fetch, calls } = recordingFetch((_url, init) => {
			// expires_in 0 forces the next call to refresh instead of reusing the cache.
			if (sent(init) === "file-refresh") {
				return json({ access_token: "first-access", expires_in: 0, refresh_token: "rotated-refresh" });
			}
			if (sent(init) === "rotated-refresh") return json({ access_token: "second-access", expires_in: 3600 });
			return json({ error: "invalid_grant" }, 400);
		});

		expect(await getVertexAccessToken({ fetch })).toBe("first-access");
		expect(await getVertexAccessToken({ fetch })).toBe("second-access");
		expect(calls.map(call => sent(call.init))).toEqual(["file-refresh", "rotated-refresh"]);
	});
});
