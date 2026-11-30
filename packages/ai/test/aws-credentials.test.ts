import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AwsAuthRefreshRequest,
	awsSsoLoginCommand,
	clearAwsCredentialCache,
	requestAwsAuthRefresh,
	resolveAwsCredentials,
	setAwsAuthRefreshHandler,
	tokenizeCredentialProcessCommand,
} from "@oh-my-pi/pi-ai/providers/aws-credentials";
import { loginAwsSso } from "@oh-my-pi/pi-ai/providers/aws-sso-login";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { removeWithRetries } from "../../utils/src/temp";
import { waitForDelayOrAbort } from "./helpers";

const ENV_KEYS = [
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"AWS_PROFILE",
	"AWS_SDK_LOAD_CONFIG",
	"AWS_REGION",
	"AWS_DEFAULT_REGION",
	"AWS_CONFIG_FILE",
	"AWS_SHARED_CREDENTIALS_FILE",
	"AWS_EC2_METADATA_DISABLED",
	"AWS_EC2_METADATA_SERVICE_ENDPOINT",
	"AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE",
	"AWS_WEB_IDENTITY_TOKEN_FILE",
	"AWS_ROLE_ARN",
	"AWS_ROLE_SESSION_NAME",
	"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
	"AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"AWS_CONTAINER_AUTHORIZATION_TOKEN",
	"AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
] as const;

function quoteForConfig(p: string): string {
	if (!/[\s"]/.test(p)) return p;
	// Wrap in double quotes; both tokenizers keep backslashes that do not
	// precede a quote, so Windows paths survive without further escaping.
	return `"${p.replace(/(["])/g, "\\$1")}"`;
}

describe("credential_process tokenization", () => {
	const quoted = String.raw`"C:\Program Files\auth\tool.exe" --json`;
	const windowsPath = [String.raw`C:\Program Files\auth\tool.exe`, "--json"];
	test.each([
		["linux", "  a\tb \n c", ["a", "b", "c"]],
		["linux", quoted, windowsPath],
		["linux", String.raw`"a\"b" "\$x" "\\n"`, ['a"b', "$x", "\\n"]],
		["linux", String.raw`'C:\path with spaces\bin' --x`, [String.raw`C:\path with spaces\bin`, "--x"]],
		["linux", String.raw`a\ b c`, ["a b", "c"]],
		["win32", quoted, windowsPath],
		[
			"win32",
			String.raw`C:\Users\me\bun.exe C:\tmp\auth.js --json`,
			[String.raw`C:\Users\me\bun.exe`, String.raw`C:\tmp\auth.js`, "--json"],
		],
		["win32", String.raw`a\"b "c\\" d\\\"e`, ['a"b', "c\\", 'd\\"e']],
		["win32", "'a b'", ["'a", "b'"]],
		["win32", 'tool "" x', ["tool", "", "x"]],
		["win32", String.raw`C:\dir\ x`, ["C:\\dir\\", "x"]],
		["linux", " \t ", []],
		["win32", " \t ", []],
	] as const)("tokenizes %s command %j", (os, cmd, expected) => {
		expect(tokenizeCredentialProcessCommand(cmd, os)).toEqual([...expected]);
	});

	test.each([
		["linux", '"half'],
		["linux", "'half"],
		["win32", '"half'],
	] as const)("rejects %s unterminated %s", (os, cmd) => {
		expect(() => tokenizeCredentialProcessCommand(cmd, os)).toThrow(/unterminated/);
	});
});

let tmp: string;
const saved = new Map<string, string | undefined>();
const expiration = "2099-01-01T00:00:00Z";

beforeEach(async () => {
	for (const key of ENV_KEYS) {
		saved.set(key, Bun.env[key]);
		delete Bun.env[key];
	}
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aws-credentials-"));
	Bun.env.AWS_EC2_METADATA_DISABLED = "true";
	Bun.env.AWS_CONFIG_FILE = await writeFixture("config", "");
	Bun.env.AWS_SHARED_CREDENTIALS_FILE = await writeFixture("credentials", "");
	clearAwsCredentialCache();
});

afterEach(async () => {
	mock.restore();
	for (const [key, value] of saved) {
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
	saved.clear();
	await removeWithRetries(tmp);
	clearAwsCredentialCache();
});

async function writeFixture(name: string, body: string): Promise<string> {
	const file = path.join(tmp, name);
	await Bun.write(file, body);
	return file;
}

async function writeRawConfig(body: string) {
	await Bun.write(path.join(tmp, "config"), body);
}

function writeConfig(profile: string, line: string) {
	return writeRawConfig(`[profile ${profile}]\n${line}\n`);
}

function providerCredentials(id: string, expires = true) {
	return {
		AccessKeyId: id,
		SecretAccessKey: `${id}-secret`,
		Token: `${id}-token`,
		Expiration: expires ? expiration : undefined,
	};
}

function stsResponse(action: string, id: string, expires = true) {
	return new Response(
		`<${action}Response><${action}Result><Credentials>
		<AccessKeyId>${id}</AccessKeyId><SecretAccessKey>${id}-secret</SecretAccessKey><SessionToken>${id}-token</SessionToken>
		${expires ? `<Expiration>${expiration}</Expiration>` : ""}</Credentials></${action}Result></${action}Response>`,
		{ headers: { "content-type": "text/xml" } },
	);
}

function expectedCredentials(id: string) {
	return {
		accessKeyId: id,
		secretAccessKey: `${id}-secret`,
		sessionToken: `${id}-token`,
		expiresAt: Date.parse(expiration),
	};
}

describe("resolveAwsCredentials", () => {
	function stsMock(captured: Array<Record<string, string>>): FetchImpl {
		return async (_input, init) => {
			const raw = typeof init?.body === "string" ? init.body : new TextDecoder().decode(init?.body as Uint8Array);
			const params = Object.fromEntries(new URLSearchParams(raw));
			captured.push(params);
			const web = params.Action === "AssumeRoleWithWebIdentity";
			return stsResponse(web ? "AssumeRoleWithWebIdentity" : "AssumeRole", web ? "AKIABASE" : "AKIAFINAL");
		};
	}

	async function installProcess(script: string) {
		const file = await writeFixture("provider.js", script);
		await writeConfig("process", `credential_process = ${quoteForConfig(process.execPath)} ${quoteForConfig(file)}`);
		return { profile: "process" };
	}

	test("decodes the Version 1 envelope including expiry and caches the result by profile", async () => {
		const file = path.join(tmp, "calls");
		const args = await installProcess(`const file = Bun.file(${JSON.stringify(file)});
			if (await file.exists()) throw new Error("credential process invoked twice");
			await Bun.write(file, "called");
			console.log(JSON.stringify({Version:1,AccessKeyId:"AKIA",SecretAccessKey:"AKIA-secret",SessionToken:"AKIA-token",Expiration:${JSON.stringify(expiration)}}));`);
		for (let i = 0; i < 2; i++) expect(await resolveAwsCredentials(args)).toEqual(expectedCredentials("AKIA"));
	});

	test.each([
		['console.log(JSON.stringify({Version:2,AccessKeyId:"a",SecretAccessKey:"b"}));', /unsupported Version 2/],
		['process.stderr.write("auth helper broke"); process.exit(7);', /exited 7.*auth helper broke/],
	] as const)("surfaces credential process failure matching %j %s", async (script, message) => {
		await expect(resolveAwsCredentials(await installProcess(script))).rejects.toThrow(message);
	});

	test("aborts a long-running helper when the caller's signal fires", async () => {
		const args = await installProcess("setTimeout(() => {}, 60_000);");
		await expect(resolveAwsCredentials({ ...args, signal: AbortSignal.timeout(50) })).rejects.toBeDefined();
	});

	test.each([true, false])("requires expiration on authenticated ECS credentials (expires=%s)", async expires => {
		Bun.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = "/v2/credentials/test";
		Bun.env.AWS_CONTAINER_AUTHORIZATION_TOKEN = "container-auth";
		const calls: Array<[string, string | null]> = [];
		const fetch: FetchImpl = async (input, init) => {
			calls.push([String(input), new Headers(init?.headers).get("authorization")]);
			return Response.json(providerCredentials("AKIAECS", expires));
		};
		const pending = resolveAwsCredentials({ fetch });
		if (expires) await expect(pending).resolves.toEqual(expectedCredentials("AKIAECS"));
		else await expect(pending).rejects.toThrow(/missing or invalid Expiration/);
		expect(calls).toEqual([["http://169.254.170.2/v2/credentials/test", "container-auth"]]);
	});

	test("rejects container relative URIs that can replace the metadata host", async () => {
		Bun.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = "//attacker.invalid/credentials";
		await expect(resolveAwsCredentials()).rejects.toThrow(/single-host absolute path/);
	});

	test.each([
		["http://imds.internal:8181", "http://imds.internal:8181/", undefined, 0],
		["http://[fd00:ec2::254]", undefined, "IPv6", 0],
		["http://slow-imds.internal", "http://slow-imds.internal", undefined, 450],
	] as const)("resolves IMDS from %s with a separate budget per hop", async (base, endpoint, mode, delay) => {
		Bun.env.AWS_EC2_METADATA_DISABLED = "false";
		if (endpoint) Bun.env.AWS_EC2_METADATA_SERVICE_ENDPOINT = endpoint;
		if (mode) Bun.env.AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE = mode;
		const urls: string[] = [];
		const fetch: FetchImpl = async (input, init) => {
			if (delay) await waitForDelayOrAbort(delay, init?.signal ?? undefined);
			urls.push(String(input));
			if (urls.length === 1) return new Response("imds-token");
			if (urls.length === 2) return new Response("test-role");
			return Response.json(providerCredentials("AKIAIMDS"));
		};
		expect(await resolveAwsCredentials({ fetch })).toEqual(expectedCredentials("AKIAIMDS"));
		expect(urls).toEqual([
			`${base}/latest/api/token`,
			`${base}/latest/meta-data/iam/security-credentials/`,
			`${base}/latest/meta-data/iam/security-credentials/test-role`,
		]);
	});

	test.each([true, false])(
		"exchanges web identity through regional STS and requires expiration (%s)",
		async expires => {
			Bun.env.AWS_WEB_IDENTITY_TOKEN_FILE = await writeFixture("identity", "signed-identity-token\n");
			Bun.env.AWS_ROLE_ARN = "arn:aws:iam::123456789012:role/test-role";
			Bun.env.AWS_ROLE_SESSION_NAME = "test-session";
			await writeConfig("regional", "region = cn-north-1");
			const fetch: FetchImpl = async (input, init) => {
				expect(String(input)).toBe("https://sts.cn-north-1.amazonaws.com.cn/");
				expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toMatchObject({
					WebIdentityToken: "signed-identity-token",
					RoleSessionName: "test-session",
				});
				return stsResponse("AssumeRoleWithWebIdentity", "AKIAWEB", expires);
			};
			const pending = resolveAwsCredentials({ profile: "regional", fetch });
			if (expires) await expect(pending).resolves.toEqual(expectedCredentials("AKIAWEB"));
			else await expect(pending).rejects.toThrow(/missing or invalid Expiration/);
		},
	);

	test("chains role_arn + source_profile through web identity then AssumeRole", async () => {
		const tokenPath = path.join(tmp, "sa-token");
		await Bun.write(tokenPath, "irsa-jwt\n");
		await writeRawConfig(
			`[profile irsa]\nrole_arn = arn:aws:iam::111122223333:role/workspace\nweb_identity_token_file = ${tokenPath}\n\n` +
				`[profile app]\nrole_arn = arn:aws:iam::111122223333:role/user\nrole_session_name = someone@example.com\n` +
				`source_profile = irsa\nexternal_id = ext-1\nduration_seconds = 1800\n`,
		);
		const captured: Array<Record<string, string>> = [];

		const creds = await resolveAwsCredentials({ profile: "app", region: "us-east-1", fetch: stsMock(captured) });

		expect(captured).toHaveLength(2);
		expect(captured[0].Action).toBe("AssumeRoleWithWebIdentity");
		expect(captured[0].RoleArn).toBe("arn:aws:iam::111122223333:role/workspace");
		expect(captured[0].WebIdentityToken).toBe("irsa-jwt");
		expect(captured[1].Action).toBe("AssumeRole");
		expect(captured[1].RoleArn).toBe("arn:aws:iam::111122223333:role/user");
		// role_session_name must survive the second hop for per-user CloudTrail attribution.
		expect(captured[1].RoleSessionName).toBe("someone@example.com");
		expect(captured[1].ExternalId).toBe("ext-1");
		expect(captured[1].DurationSeconds).toBe("1800");
		expect(creds).toEqual({
			accessKeyId: "AKIAFINAL",
			secretAccessKey: "AKIAFINAL-secret",
			sessionToken: "AKIAFINAL-token",
			expiresAt: Date.parse("2099-01-01T00:00:00Z"),
		});
	});

	test("SigV4-signs the AssumeRole hop with the source profile's credentials", async () => {
		await writeRawConfig(
			`[profile base]\naws_access_key_id = AKIASOURCE\naws_secret_access_key = source-secret\n\n` +
				`[profile role]\nrole_arn = arn:aws:iam::111122223333:role/target\nsource_profile = base\n`,
		);
		let authorization: string | null = null;
		const fetchImpl: FetchImpl = async (_input, init) => {
			authorization = new Headers(init?.headers).get("authorization");
			return stsResponse("AssumeRole", "AKIAROLE");
		};

		const creds = await resolveAwsCredentials({ profile: "role", region: "us-east-1", fetch: fetchImpl });

		expect(authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIASOURCE\//);
		expect(creds.accessKeyId).toBe("AKIAROLE");
	});

	test("rejects role_arn without a base credential source", async () => {
		await writeRawConfig(`[profile orphan]\nrole_arn = arn:aws:iam::111122223333:role/target\n`);
		await expect(resolveAwsCredentials({ profile: "orphan", region: "us-east-1" })).rejects.toThrow(
			/sets role_arn without source_profile/,
		);
	});

	test("detects source_profile cycles", async () => {
		await writeRawConfig(
			`[profile a]\nrole_arn = arn:aws:iam::1:role/a\nsource_profile = b\n\n` +
				`[profile b]\nrole_arn = arn:aws:iam::1:role/b\nsource_profile = a\n`,
		);
		await expect(resolveAwsCredentials({ profile: "a", region: "us-east-1" })).rejects.toThrow(/cycle/);
	});
});

describe("resolveAwsCredentials SSO token refresh", () => {
	let cacheDir: string;
	const START_URL = "https://example.awsapps.com/start";
	const SESSION = "my-session";
	const filename = `${new Bun.CryptoHasher("sha1").update(SESSION).digest("hex")}.json`;

	beforeEach(async () => {
		spyOn(os, "homedir").mockReturnValue(tmp);
		cacheDir = path.join(tmp, ".aws", "sso", "cache");
		await fs.mkdir(cacheDir, { recursive: true });
		await writeRawConfig(`[profile sso-test]
			sso_session = ${SESSION}
			sso_account_id = 111122223333
			sso_role_name = TestRole
			region = us-east-1

			[sso-session ${SESSION}]
			sso_start_url = ${START_URL}
			sso_region = us-east-1
		`);
	});

	async function writeCachedToken(token: Record<string, unknown>): Promise<string> {
		const file = path.join(cacheDir, filename);
		await Bun.write(file, JSON.stringify(token));
		return file;
	}

	function expiredToken(overrides: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			startUrl: START_URL,
			region: "us-east-1",
			accessToken: "stale-access-token",
			expiresAt: new Date(Date.now() - 60_000).toISOString(),
			refreshToken: "refresh-token-1",
			clientId: "client-id",
			clientSecret: "client-secret",
			registrationExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
			...overrides,
		};
	}

	async function ssoFixture(overrides: Record<string, unknown> = {}, oidcStatus = 200) {
		const file = await writeCachedToken(expiredToken(overrides));
		const oidc: unknown[] = [];
		const bearer: Array<string | null> = [];
		const fetch: FetchImpl = async (input, init) => {
			if (String(input).includes("oidc.")) {
				oidc.push(JSON.parse(String(init?.body)));
				if (oidcStatus !== 200) return Response.json({ error: "invalid_grant" }, { status: oidcStatus });
				return Response.json({
					accessToken: "fresh-access-token",
					expiresIn: 3600,
					tokenType: "Bearer",
					refreshToken: "refresh-token-2",
				});
			}
			bearer.push(new Headers(init?.headers).get("x-amz-sso_bearer_token"));
			return Response.json({
				roleCredentials: {
					accessKeyId: "ASIASSO",
					secretAccessKey: "sso-secret",
					sessionToken: "sso-token",
					expiration: Date.now() + 3_600_000,
				},
			});
		};
		return { file, oidc, bearer, fetch, resolve: () => resolveAwsCredentials({ profile: "sso-test", fetch }) };
	}

	test("refreshes an expired token, uses it at the portal, and persists the rotated grant", async () => {
		const { file, oidc, bearer, resolve } = await ssoFixture();
		expect(await resolve()).toMatchObject({ accessKeyId: "ASIASSO" });
		expect(oidc).toMatchObject([
			{
				grantType: "refresh_token",
				refreshToken: "refresh-token-1",
				clientId: "client-id",
				clientSecret: "client-secret",
			},
		]);
		expect(bearer).toEqual(["fresh-access-token"]);
		const persisted = await Bun.file(file).json();
		expect(persisted).toMatchObject({
			accessToken: "fresh-access-token",
			refreshToken: "refresh-token-2",
			startUrl: START_URL,
			clientSecret: "client-secret",
		});
		expect(Date.parse(persisted.expiresAt)).toBeGreaterThan(Date.now());
		expect(await fs.readdir(cacheDir)).toEqual([filename]);
	});

	test("leaves a still-valid token alone", async () => {
		const { oidc, bearer, resolve } = await ssoFixture({
			accessToken: "live-token",
			expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
		});
		await resolve();
		expect(oidc).toEqual([]);
		expect(bearer).toEqual(["live-token"]);
	});

	test.each([
		["absent grant", { refreshToken: undefined, clientId: undefined, clientSecret: undefined }, 0],
		["rejected exchange", {}, 1],
		["expired registration", { registrationExpiresAt: new Date(Date.now() - 86_400_000).toISOString() }, 0],
	] as const)("requires aws sso login on %s", async (_, overrides, calls) => {
		const { oidc, bearer, resolve } = await ssoFixture(overrides, 400);
		await expect(resolve()).rejects.toThrow(
			/has expired\. Run 'aws sso login --sso-session my-session' to refresh\.$/,
		);
		expect(oidc).toHaveLength(calls);
		expect(bearer).toEqual([]);
	});

	describe("host auth refresh handler", () => {
		afterEach(() => setAwsAuthRefreshHandler(undefined));

		const liveToken = () =>
			expiredToken({ accessToken: "renewed-token", expiresAt: new Date(Date.now() + 3_600_000).toISOString() });

		test("renews a session the refresh grant cannot, then retries", async () => {
			const { bearer, resolve } = await ssoFixture({}, 400);
			const requests: AwsAuthRefreshRequest[] = [];
			setAwsAuthRefreshHandler(async request => {
				requests.push(request);
				await writeCachedToken(liveToken());
				return { refreshed: true };
			});

			const creds = await resolve();

			expect(creds.accessKeyId).toBe("ASIASSO");
			expect(requests).toEqual([
				{
					kind: "sso-token-expired",
					sso: { profile: "sso-test", startUrl: START_URL, region: "us-east-1", sessionName: SESSION },
					startedAt: expect.any(Number),
				},
			]);
			expect(bearer).toEqual(["renewed-token"]);
		});

		test("profiles sharing a session sign in once", async () => {
			const profile = (name: string) =>
				`[profile ${name}]\nsso_session = ${SESSION}\nsso_account_id = 111122223333\nsso_role_name = TestRole\n\n`;
			await writeRawConfig(
				`${profile("a")}${profile("b")}[sso-session ${SESSION}]\nsso_start_url = ${START_URL}\nsso_region = us-east-1\n`,
			);
			const { oidc, fetch } = await ssoFixture({}, 400);
			// Hold the renewal until both profiles' refresh exchanges were rejected, so
			// the second failure overlaps the first renewal (joining it, or retrying
			// once it completed) instead of starting a second one.
			const bothRejected = Promise.withResolvers<void>();
			const fetchImpl: FetchImpl = async (input, init) => {
				const response = await fetch(input, init);
				if (oidc.length === 2) bothRejected.resolve();
				return response;
			};
			let calls = 0;
			setAwsAuthRefreshHandler(async () => {
				calls++;
				await bothRejected.promise;
				await writeCachedToken(liveToken());
				return { refreshed: true };
			});

			const results = await Promise.all(
				["a", "b"].map(p => resolveAwsCredentials({ profile: p, fetch: fetchImpl })),
			);

			expect(results.map(c => c.accessKeyId)).toEqual(["ASIASSO", "ASIASSO"]);
			expect(calls).toBe(1);
		});

		test("a failed renewal surfaces the SSO error with the failure, without retrying", async () => {
			const { bearer, resolve } = await ssoFixture({ refreshToken: undefined });
			setAwsAuthRefreshHandler(async () => {
				throw new Error("Login cancelled");
			});

			await expect(resolve()).rejects.toThrow(
				/has expired\. Run 'aws sso login --sso-session my-session' to refresh\. Automatic sign-in failed: Login cancelled$/,
			);
			expect(bearer).toEqual([]);
		});

		test("the renewal aborts only once every waiting request is cancelled", async () => {
			const signals: AbortSignal[] = [];
			const release = Promise.withResolvers<void>();
			setAwsAuthRefreshHandler(async (_request, signal) => {
				signals.push(signal);
				await release.promise;
				return { refreshed: true };
			});
			const request: AwsAuthRefreshRequest = {
				kind: "sso-token-expired",
				sso: { profile: "p", startUrl: START_URL, region: "us-east-1", sessionName: SESSION },
				startedAt: Date.now(),
			};
			const first = new AbortController();
			const second = new AbortController();
			const waits = [requestAwsAuthRefresh(request, first.signal), requestAwsAuthRefresh(request, second.signal)];
			for (const wait of waits) wait.catch(() => {});

			first.abort(new Error("first cancelled"));
			await expect(waits[0]).rejects.toThrow("first cancelled");
			// The other request still waits on the sign-in.
			expect(signals.map(s => s.aborted)).toEqual([false]);

			second.abort(new Error("second cancelled"));
			await expect(waits[1]).rejects.toThrow("second cancelled");
			expect(signals.map(s => s.aborted)).toEqual([true]);
			release.resolve();
		});

		test("an OIDC outage reports a refresh failure instead of starting a sign-in", async () => {
			const { resolve } = await ssoFixture({}, 503);
			let calls = 0;
			setAwsAuthRefreshHandler(async () => {
				calls++;
				return { refreshed: true };
			});

			await expect(resolve()).rejects.toThrow(
				/refresh for https:\/\/example\.awsapps\.com\/start failed \(HTTP 503\); retry the request\.$/,
			);
			expect(calls).toBe(0);
		});

		test("a completed renewal only answers earlier requests for the same session", async () => {
			const sso = (sessionName: string) => ({
				profile: sessionName,
				startUrl: START_URL,
				region: "us-east-1",
				sessionName,
			});
			const renewed: string[] = [];
			setAwsAuthRefreshHandler(async request => {
				renewed.push(request.sso.sessionName ?? "");
				return { refreshed: true };
			});
			const startedAt = Date.now() - 1_000;
			const request = (name: string) => ({
				kind: "sso-token-expired" as const,
				sso: sso(name),
				startedAt,
			});

			await requestAwsAuthRefresh(request("a"));
			// Same session, read before that renewal (a subagent's stale request): no second sign-in.
			expect(await requestAwsAuthRefresh(request("a"))).toEqual({ refreshed: true });
			// Another session read just as early still gets its own renewal.
			await requestAwsAuthRefresh(request("b"));

			expect(renewed).toEqual(["a", "b"]);
		});

		test("a handler that throws synchronously does not block later renewals", async () => {
			const { resolve } = await ssoFixture({ refreshToken: undefined });
			let calls = 0;
			setAwsAuthRefreshHandler(() => {
				calls++;
				if (calls === 1) throw new Error("host not ready");
				return writeCachedToken(liveToken()).then(() => ({ refreshed: true }) as const);
			});

			await expect(resolve()).rejects.toThrow(/Automatic sign-in failed: host not ready$/);
			const creds = await resolve();

			expect(creds.accessKeyId).toBe("ASIASSO");
			expect(calls).toBe(2);
		});

		test("the login command in the error quotes AWS config names as literal shell words", async () => {
			// Expands under double quotes (the old quoting); harmless if it ever does.
			const name = "it's $HOME";
			const command = awsSsoLoginCommand({
				profile: "q",
				startUrl: START_URL,
				region: "us-east-1",
				sessionName: name,
			});

			const argv = await Bun.$`sh -c ${`printf '%s\\n' ${command.replace(/^aws /, "")}`}`.text();
			expect(argv.split("\n")).toEqual(["sso", "login", "--sso-session", name, ""]);
		});
	});

	describe("loginAwsSso", () => {
		const sso = { profile: "sso-test", startUrl: START_URL, region: "us-east-1", sessionName: SESSION };
		const AWS_INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

		/** Mock SSO-OIDC: `/client/register`, `/device_authorization`, `/token`. */
		function oidcMock(calls: Array<{ path: string; body: Record<string, unknown> }>): FetchImpl {
			return Object.assign(
				async (input: string | URL | Request, init?: RequestInit) => {
					const { pathname } = new URL(String(input));
					calls.push({ path: pathname, body: JSON.parse(String(init?.body)) });
					switch (pathname) {
						case "/client/register":
							return Response.json({
								clientId: "client-id",
								clientSecret: "client-secret",
								clientSecretExpiresAt: Math.floor(Date.now() / 1000) + 90 * 86_400,
							});
						case "/device_authorization":
							return Response.json({
								deviceCode: "device-code",
								userCode: "ABCD-EFGH",
								verificationUriComplete: "https://device.example/?user_code=ABCD-EFGH",
								interval: 1,
								expiresIn: 600,
							});
						case "/token":
							return Response.json({
								accessToken: "signed-in-token",
								expiresIn: 3600,
								refreshToken: "new-refresh",
							});
					}
					return new Response("unexpected", { status: 404 });
				},
				{ preconnect: fetch.preconnect },
			);
		}

		test("a device sign-in writes the token where the AWS CLI and omp's refresh read it", async () => {
			// A dead grant omp cannot refresh; the sign-in replaces it.
			const { bearer, resolve } = await ssoFixture({ refreshToken: undefined });
			const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
			const shown: string[] = [];

			await loginAwsSso(
				sso,
				{ fetch: oidcMock(calls), onAuth: info => shown.push(info.url, info.instructions ?? "") },
				{ remote: true },
			);

			expect(shown).toEqual([
				"https://device.example/?user_code=ABCD-EFGH",
				"Confirm code ABCD-EFGH in the browser",
			]);
			expect(calls[0]).toEqual({
				path: "/client/register",
				body: { clientType: "public", clientName: "omp", scopes: ["sso:account:access"] },
			});
			expect(await Bun.file(path.join(cacheDir, filename)).json()).toEqual({
				startUrl: START_URL,
				region: "us-east-1",
				accessToken: "signed-in-token",
				expiresAt: expect.stringMatching(AWS_INSTANT),
				clientId: "client-id",
				clientSecret: "client-secret",
				registrationExpiresAt: expect.stringMatching(AWS_INSTANT),
				refreshToken: "new-refresh",
			});
			expect(await resolve()).toMatchObject({ accessKeyId: "ASIASSO" });
			expect(bearer).toEqual(["signed-in-token"]);
		});

		test("a browser sign-in redeems the code with the verifier its challenge commits to", async () => {
			const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
			let authorize: URL | undefined;
			let callback: Promise<Response> | undefined;

			await loginAwsSso(sso, {
				fetch: oidcMock(calls),
				onAuth: info => {
					authorize = new URL(info.url);
					// The browser, redirected back after the user approves.
					const redirect = new URL(String(authorize.searchParams.get("redirect_uri")));
					redirect.search = new URLSearchParams({
						code: "auth-code",
						state: String(authorize.searchParams.get("state")),
					}).toString();
					callback = fetch(redirect);
				},
			});
			await callback;

			const params = Object.fromEntries(authorize?.searchParams ?? []);
			expect(`${authorize?.origin}${authorize?.pathname}`).toBe("https://oidc.us-east-1.amazonaws.com/authorize");
			expect(params).toMatchObject({
				response_type: "code",
				client_id: "client-id",
				code_challenge_method: "S256",
				scopes: "sso:account:access",
				redirect_uri: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/),
			});
			expect(calls.map(call => call.path)).toEqual(["/client/register", "/token"]);
			expect(calls[0].body).toMatchObject({
				grantTypes: ["authorization_code", "refresh_token"],
				redirectUris: ["http://127.0.0.1/oauth/callback"],
				issuerUrl: START_URL,
			});
			const exchange = calls[1].body;
			expect(exchange).toMatchObject({
				grantType: "authorization_code",
				code: "auth-code",
				redirectUri: params.redirect_uri,
			});
			const digest = new Bun.CryptoHasher("sha256").update(String(exchange.codeVerifier)).digest("base64url");
			expect(digest).toBe(params.code_challenge);
			expect((await Bun.file(path.join(cacheDir, filename)).json()).accessToken).toBe("signed-in-token");
		});
	});
});
