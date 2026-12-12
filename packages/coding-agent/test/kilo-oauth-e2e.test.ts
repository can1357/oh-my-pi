/**
 * E2E for the UTS Kilo login: spawns the real `cli.ts` with a Bun `--preload`
 * that routes the production UTS/Gateway hosts to a loopback fixture, with
 * disposable agent dirs. Covers the
 * loopback login, the SSH device flow, `token --list` / `--force-refresh`, an
 * inference request carrying the bearer and no organization header, and RPC
 * logout (revoke with the stored refresh token only).
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { startTestBroker } from "./helpers/t-coding-agen-41";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const kiloPreload = path.resolve(import.meta.dir, "fixtures/kilo-oauth-e2e-preload.ts");
const UTS_ISSUER = "https://uts.kiloapps.io";
const SUB = "user-123";

function jwt(claims: Record<string, unknown>): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.sig`;
}

const inferenceAccess = (tag: string) => jwt({ sub: SUB, org: "org-9", email: "jwt@example.com", tag });
const profileAccess = jwt({ sub: SUB, org: "org-9" });

interface RecordedRequest {
	path: string;
	body: string;
	authorization: string | null;
	orgHeader: string | null;
}

function startFixture() {
	const requests: RecordedRequest[] = [];
	const tokens = (refreshToken: string, accessTag: string) =>
		Response.json({
			access_token: "top-level-must-be-ignored",
			token_type: "Bearer",
			expires_in: 3600,
			scope: "kilo-gateway:inference kilo-gateway:profile.read",
			refresh_token: refreshToken,
			refresh_token_expires_in: 86_400,
			issued_tokens: [
				{
					access_token: profileAccess,
					token_type: "Bearer",
					scope: "kilo-gateway:profile.read",
					audience: "kilo-gateway",
					expires_in: 3600,
				},
				{
					access_token: inferenceAccess(accessTag),
					token_type: "Bearer",
					scope: "kilo-gateway:inference",
					audience: "kilo-gateway",
					expires_in: 3600,
				},
			],
		});
	let serverBase = "";
	const server: Bun.Server<unknown> = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req: Request): Promise<Response> {
			const url = new URL(req.url);
			const body = req.method === "POST" ? await req.text() : "";
			requests.push({
				path: url.pathname,
				body,
				authorization: req.headers.get("authorization"),
				orgHeader: req.headers.get("x-kilocode-organizationid"),
			});
			if (url.pathname === "/device_authorization") {
				return Response.json({
					device_code: "dc-1",
					user_code: "ABCD-EFGH",
					verification_uri: `${serverBase}/device`,
					expires_in: 300,
					interval: 1,
				});
			}
			if (url.pathname === "/token") {
				const params = new URLSearchParams(body);
				const grant = params.get("grant_type");
				if (grant === "urn:ietf:params:oauth:grant-type:device_code") return tokens("rt-device", "device");
				if (grant === "authorization_code") return tokens("rt-loopback", "loopback");
				if (grant === "refresh_token") return tokens("rt-rotated", "rotated");
				return new Response(JSON.stringify({ error: "unsupported_grant_type" }), { status: 400 });
			}
			if (url.pathname === "/api/v1/profile") {
				return Response.json({
					account: { id: SUB, name: null, email: "profile@example.com" },
					organization: { id: "org-9", name: "Org Nine" },
					balance: { credits: 100, isDepleted: false },
				});
			}
			if (url.pathname === "/revoke") return new Response(null, { status: 200 });
			if (url.pathname === "/api/gateway/models") {
				return Response.json({
					object: "list",
					data: [
						{
							id: "kilo-oauth-fixture",
							object: "model",
							created: 0,
							owned_by: "kilo",
							name: "Kilo OAuth Fixture",
							context_length: 200_000,
							max_completion_tokens: 1024,
							top_provider: { context_length: 200_000, max_completion_tokens: 1024 },
							pricing: { prompt: "0", completion: "0" },
						},
					],
				});
			}
			// Inference is accepted only at the catalog's `/api/gateway` alias:
			// routing it to `/api/v1` instead must fail this fixture.
			if (url.pathname === "/api/gateway/chat/completions") {
				const frame = (delta: unknown, finish: string | null) =>
					`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
				return new Response(
					frame({ role: "assistant", content: "hi" }, null) + frame({}, "stop") + "data: [DONE]\n\n",
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			return new Response("not found", { status: 404 });
		},
	});
	serverBase = `http://127.0.0.1:${server.port}`;
	return { server, requests, base: serverBase };
}

/** Line-buffered stdout reader for a spawned child. */
function lineReader(stream: ReadableStream<Uint8Array>) {
	const lines: string[] = [];
	const seen: string[] = [];
	let buffer = "";
	let streamError: Error | undefined;
	const decoder = new TextDecoder("utf-8");
	const waiters: Array<{
		predicate: (line: string) => boolean;
		resolve: (line: string) => void;
		reject: (error: Error) => void;
	}> = [];
	const deliver = (line: string): void => {
		seen.push(line);
		const index = waiters.findIndex(waiter => waiter.predicate(line));
		if (index >= 0) {
			const [waiter] = waiters.splice(index, 1);
			waiter?.resolve(line);
		} else {
			lines.push(line);
		}
	};
	void (async () => {
		try {
			for await (const chunk of stream) {
				buffer += decoder.decode(chunk, { stream: true });
				let newline = buffer.indexOf("\n");
				while (newline >= 0) {
					deliver(buffer.slice(0, newline).replace(/\r$/, ""));
					buffer = buffer.slice(newline + 1);
					newline = buffer.indexOf("\n");
				}
			}
			buffer += decoder.decode();
			if (buffer.length > 0) deliver(buffer.replace(/\r$/, ""));
		} catch (error) {
			streamError = error instanceof Error ? error : new Error(String(error));
		}
		// EOF or stream error: every pending (and future unmatched) read
		// rejects instead of hanging until the test timeout.
		streamError ??= new Error("child stdout ended before a matching line arrived");
		for (const waiter of waiters.splice(0)) waiter.reject(streamError);
	})();
	return {
		lines,
		seen,
		nextLine(predicate: (line: string) => boolean): Promise<string> {
			const index = lines.findIndex(predicate);
			if (index >= 0) return Promise.resolve(lines.splice(index, 1)[0]);
			if (streamError) return Promise.reject(streamError);
			const { promise, resolve, reject } = Promise.withResolvers<string>();
			waiters.push({ predicate, resolve, reject });
			return promise;
		},
	};
}

/** Every spawned child, registered at spawn so teardown can always reap it. */
const liveChildren = new Set<Bun.Subprocess<"pipe", "pipe", "pipe">>();
const childStderr = new Map<Bun.Subprocess<"pipe", "pipe", "pipe">, string>();
const childStderrDone = new Map<Bun.Subprocess<"pipe", "pipe", "pipe">, Promise<void>>();

function trackChild<T extends Bun.Subprocess<"pipe", "pipe", "pipe">>(proc: T): T {
	liveChildren.add(proc);
	childStderr.set(proc, "");
	const decoder = new TextDecoder("utf-8");
	const done = (async () => {
		try {
			for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
				childStderr.set(proc, (childStderr.get(proc) ?? "") + decoder.decode(chunk, { stream: true }));
			}
			childStderr.set(proc, (childStderr.get(proc) ?? "") + decoder.decode());
		} catch {
			// The buffer keeps whatever arrived before the stream failed.
		}
	})();
	childStderrDone.set(proc, done);
	void proc.exited.then(() => {
		liveChildren.delete(proc);
	});
	return proc;
}

async function stderrOf(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<string> {
	await childStderrDone.get(proc);
	return childStderr.get(proc) ?? "";
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
	// Reap every child on every exit path before fixtures stop: close stdin
	// or terminate, await `.exited`, and drain stderr, with short deadlines.
	for (const proc of [...liveChildren]) {
		try {
			proc.stdin.end();
		} catch {
			// Already closed.
		}
		try {
			proc.kill("SIGTERM");
		} catch {
			// Already exited.
		}
		const exited = await Promise.race([
			proc.exited.then(() => true),
			Bun.sleep(2_000).then(() => false),
		]);
		if (!exited) {
			try {
				proc.kill("SIGKILL");
			} catch {
				// Already exited.
			}
			await Promise.race([proc.exited, Bun.sleep(2_000)]);
		}
		await Promise.race([childStderrDone.get(proc), Bun.sleep(2_000)]);
		liveChildren.delete(proc);
		childStderr.delete(proc);
		childStderrDone.delete(proc);
	}
	await cleanup?.();
	cleanup = undefined;
});

/**
 * Minimal allowlisted environment for spawned CLI children: nothing is
 * inherited from the parent process except `PATH` (the child binary is
 * absolute, but subprocess lookups and the dummy `BROWSER=true` opener need
 * it). Home and every XDG root point inside the test temp dir, and browser
 * launching is suppressed (`BROWSER=true` is the no-op `true` binary;
 * `NO_BROWSER=1` for launchers that honor it) so login flows never open a
 * real browser on the host.
 */
function childEnv(homeDir: string, extra: Record<string, string> = {}): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: homeDir,
		XDG_CONFIG_HOME: path.join(homeDir, ".config"),
		XDG_DATA_HOME: path.join(homeDir, ".local", "share"),
		XDG_STATE_HOME: path.join(homeDir, ".local", "state"),
		XDG_CACHE_HOME: path.join(homeDir, ".cache"),
		TMPDIR: path.join(homeDir, "tmp"),
		LANG: "C.UTF-8",
		BROWSER: "true",
		NO_BROWSER: "1",
		PI_TEST_RUNTIME: "1",
		NO_COLOR: "1",
		...extra,
	};
}

/**
 * Stub the native browser openers (`open` on macOS, `xdg-open` on Linux)
 * that `openPath` spawns by bare name from `PATH`: logging scripts in a
 * temp `bin` dir, prepended to the child `PATH`, so no real browser can
 * ever open during E2E regardless of platform.
 */
function stubNativeOpeners(root: TempDir): { binDir: string; logPath: string } {
	const binDir = root.join("bin");
	const logPath = root.join("opener.log");
	fs.mkdirSync(binDir, { recursive: true });
	const script = `#!/bin/sh\nprintf '%s\\n' "$0 $*" >> ${JSON.stringify(logPath)}\nexit 0\n`;
	for (const name of ["open", "xdg-open"]) {
		const file = path.join(binDir, name);
		fs.writeFileSync(file, script);
		fs.chmodSync(file, 0o755);
	}
	return { binDir, logPath };
}

function spawnCli(agentDir: string, args: string[], env: Record<string, string>) {
	fs.mkdirSync(agentDir, { recursive: true });
	if (env.HOME) fs.mkdirSync(env.HOME, { recursive: true });
	if (env.TMPDIR) fs.mkdirSync(env.TMPDIR, { recursive: true });
	return trackChild(
		Bun.spawn([process.execPath, "--preload", kiloPreload, cliEntry, ...args], {
			cwd: agentDir,
			env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 90_000,
		}),
	);
}

interface RpcLogoutResponse {
	success?: boolean;
	error?: string;
	data?: { accounts?: Array<Record<string, unknown>> };
}

/** Read the next RPC response frame by parsed id, never by substring. */
async function rpcLine(
	reader: { nextLine(predicate: (line: string) => boolean): Promise<string> },
	id: number,
): Promise<RpcLogoutResponse> {
	const line = await reader.nextLine(candidate => {
		try {
			const parsed: unknown = JSON.parse(candidate);
			return typeof parsed === "object" && parsed !== null && "id" in parsed && parsed.id === id;
		} catch {
			return false;
		}
	});
	const parsed: unknown = JSON.parse(line);
	return typeof parsed === "object" && parsed !== null ? (parsed as RpcLogoutResponse) : {};
}

async function runToExit(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<{ stdout: string; stderr: string }> {
	try {
		proc.stdin.end();
	} catch {
		// Already closed.
	}
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), stderrOf(proc), proc.exited]);
	expect(code, stderr).toBe(0);
	return { stdout, stderr };
}

// POSIX-only: relies on PATH-shadowed `open`/`xdg-open` scripts to block native browser launches.
describe.skipIf(process.platform === "win32")("kilo UTS CLI end-to-end", () => {
	it("preload blocks fetches to non-loopback hosts", async () => {
		const proc = Bun.spawn(
			[process.execPath, "--preload", kiloPreload, "-e", 'await fetch("https://example.com/")'],
			{
				env: { PATH: process.env.PATH ?? "", KILO_E2E_FIXTURE_BASE: "http://127.0.0.1:9" },
				stdout: "pipe",
				stderr: "pipe",
				timeout: 30_000,
			},
		);
		const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
		expect(code).not.toBe(0);
		expect(stderr).toContain("blocked fetch to non-loopback host example.com");
	});

	it("native opener stubs shadow the real open/xdg-open on PATH", async () => {
		const root = TempDir.createSync("omp-kilo-opener-stub-");
		cleanup = async () => {
			await root.remove();
		};
		const stub = stubNativeOpeners(root);
		const pathEnv = `${stub.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`;
		const proc = Bun.spawn(
			[
				process.execPath,
				"-e",
				'const a = Bun.spawn(["xdg-open", "https://uts.kiloapps.io/authorize?probe=xdg"]); const b = Bun.spawn(["open", "https://uts.kiloapps.io/authorize?probe=open"]); console.log(await a.exited, await b.exited);',
			],
			{ env: { PATH: pathEnv }, stdout: "pipe", stderr: "pipe", timeout: 30_000 },
		);
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(code, stderr).toBe(0);
		expect(stdout).toContain("0 0");
		const log = fs.readFileSync(stub.logPath, "utf8");
		expect(log).toContain("xdg-open https://uts.kiloapps.io/authorize?probe=xdg");
		expect(log).toContain("open https://uts.kiloapps.io/authorize?probe=open");
	});

	it("preload lets loopback fetches through to the real fetch", async () => {
		const proc = Bun.spawn(
			[
				process.execPath,
				"--preload",
				kiloPreload,
				"-e",
				'try { await fetch("http://127.0.0.1:9/"); } catch (error) { console.log("fetch-attempted:", String(error).includes("blocked")); }',
			],
			{
				env: { PATH: process.env.PATH ?? "", KILO_E2E_FIXTURE_BASE: "http://127.0.0.1:9" },
				stdout: "pipe",
				stderr: "pipe",
				timeout: 30_000,
			},
		);
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(code, stderr).toBe(0);
		expect(stdout).toContain("fetch-attempted: false");
	});
	it("logs in via loopback, lists and force-refreshes the token, sends inference without an org header, and logs out over RPC", async () => {
		const fixture = startFixture();
		const root = TempDir.createSync("omp-kilo-e2e-");
		const agentDir = root.join("agent");
		cleanup = async () => {
			fixture.server.stop(true);
			await root.remove();
		};
		const openerStub = stubNativeOpeners(root);
		const baseEnv = childEnv(root.join("home"), {
			PI_CODING_AGENT_DIR: agentDir,
			KILO_E2E_FIXTURE_BASE: fixture.base,
			PATH: `${openerStub.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		});

		// Loopback login (desktop): the authorize URL names the child's
		// 127.0.0.1 callback; drive it like a browser with the fixture issuer.
		const login = spawnCli(agentDir, ["login", "kilo"], { ...baseEnv, DISPLAY: ":0" });
		const loginLines = lineReader(login.stdout);
		const authorizeLine = await loginLines.nextLine(line => line.startsWith(`${UTS_ISSUER}/authorize?`));
		const authorize = new URL(authorizeLine.trim());
		const redirectUri = authorize.searchParams.get("redirect_uri") ?? "";
		const state = authorize.searchParams.get("state") ?? "";
		expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
		const callback = await fetch(`${redirectUri}?iss=${UTS_ISSUER}&state=${state}&code=code-1`);
		expect(callback.status).toBe(200);
		const [loginStderr, loginCode] = await Promise.all([stderrOf(login), login.exited]);
		expect(loginCode, loginStderr).toBe(0);
		expect(loginLines.seen.join("\n")).toContain("Logged in");
		const tokenPost = fixture.requests.find(r => r.path === "/token" && r.body.includes("authorization_code"));
		expect(new URLSearchParams(tokenPost?.body ?? "").get("code_verifier")).toBeTruthy();
		// Any browser-open attempt hit the logging stub (never a real opener);
		// every captured line must be the authorize URL the flow advertised.
		if (fs.existsSync(openerStub.logPath)) {
			for (const line of fs.readFileSync(openerStub.logPath, "utf8").trim().split("\n")) {
				if (line) expect(line).toContain(`${UTS_ISSUER}/authorize?`);
			}
		}

		// `token kilo --list` names the account with its org.
		const list = await runToExit(spawnCli(agentDir, ["token", "kilo", "--list"], { ...baseEnv, CI: "true" }));
		expect(list.stdout).toContain("profile@example.com (Org Nine)");

		// `--force-refresh` rotates through /token and prints the new bearer.
		const refreshed = await runToExit(
			spawnCli(agentDir, ["token", "kilo", "--force-refresh"], { ...baseEnv, CI: "true" }),
		);
		const access = refreshed.stdout.trim().split("\n").at(-1) ?? "";
		expect(access).toBe(inferenceAccess("rotated"));
		const refreshPost = fixture.requests.find(
			r => r.path === "/token" && r.body.includes("grant_type=refresh_token"),
		);
		expect(new URLSearchParams(refreshPost?.body ?? "").get("refresh_token")).toBe("rt-loopback");
		expect(refreshPost?.authorization).toBeNull();

		// Inference through the real CLI with the stored login: the catalog
		// supplies `kilo-oauth-fixture` from `/api/gateway/models` and routes
		// the chat POST to its `/api/gateway` alias. No model is built here
		// and no bearer is passed to the child; the fixture sees the fresh
		// inference bearer, the fixture model, and no organization header.
		await runToExit(
			spawnCli(agentDir, ["models", "refresh"], {
				...baseEnv,
				CI: "true",
				PI_TEST_RUNTIME: "0",
			}),
		);
		const answer = await runToExit(
			spawnCli(agentDir, ["-p", "--no-session", "--provider", "kilo", "--model", "kilo-oauth-fixture", "hi"], {
				...baseEnv,
				CI: "true",
				PI_TEST_RUNTIME: "0",
			}),
		);
		expect(answer.stdout).toContain("hi");
		expect(fixture.requests.some(r => r.path === "/api/v1/chat/completions")).toBe(false);
		const inference = fixture.requests.find(r => r.path === "/api/gateway/chat/completions");
		expect(inference?.authorization).toBe(`Bearer ${access}`);
		expect(JSON.parse(inference?.body ?? "{}")).toMatchObject({ model: "kilo-oauth-fixture" });
		expect(inference?.orgHeader).toBeNull();

		// RPC logout revokes the currently stored (rotated) refresh token.
		const rpc = spawnCli(agentDir, ["--mode", "rpc", "--no-ui"], { ...baseEnv, CI: "true" });
		const rpcLines = lineReader(rpc.stdout);
		rpc.stdin.write(`${JSON.stringify({ id: 1, type: "get_logout_accounts", providerId: "kilo" })}\n`);
		await rpc.stdin.flush();
		const accounts = await rpcLine(rpcLines, 1);
		// Baseline wire contract: a present `connection` always carries a
		// string `disconnectLabel` (older SDKs reject anything else).
		for (const account of accounts.data?.accounts ?? []) {
			const connection: unknown = account.connection;
			if (typeof connection === "object" && connection !== null && "disconnectLabel" in connection) {
				expect(connection.disconnectLabel).toBeTypeOf("string");
			} else if (connection !== undefined) {
				throw new Error("logout account connection lacks disconnectLabel");
			}
		}
		const credentialId = accounts.data?.accounts?.[0]?.credentialId;
		expect(credentialId).toBeTypeOf("number");
		rpc.stdin.write(`${JSON.stringify({ id: 2, type: "logout", providerId: "kilo", credentialId })}\n`);
		await rpc.stdin.flush();
		const logout = await rpcLine(rpcLines, 2);
		expect(logout.success).toBe(true);
		rpc.kill("SIGKILL");
		await rpc.exited;

		const revoke = fixture.requests.find(r => r.path === "/revoke");
		expect(revoke).toBeTruthy();
		expect(new URLSearchParams(revoke?.body ?? "").get("token")).toBe("rt-rotated");
		expect(revoke?.authorization).toBeNull();
		expect(revoke?.body).not.toContain(access);
	}, 240_000);

	it("uses the device flow over SSH (no loopback callback advertised)", async () => {
		const fixture = startFixture();
		const root = TempDir.createSync("omp-kilo-e2e-ssh-");
		const agentDir = root.join("agent");
		cleanup = async () => {
			fixture.server.stop(true);
			await root.remove();
		};
		const openerStub = stubNativeOpeners(root);
		const proc = spawnCli(
			agentDir,
			["login", "kilo"],
			childEnv(root.join("home"), {
				PI_CODING_AGENT_DIR: agentDir,
				KILO_E2E_FIXTURE_BASE: fixture.base,
				PATH: `${openerStub.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
				SSH_CONNECTION: "203.0.113.1 22",
			}),
		);
		const done = await runToExit(proc);
		// The device flow does attempt to open the device page, but only the
		// logging stub can capture it: every line must be the device URL.
		expect(fs.existsSync(openerStub.logPath)).toBe(true);
		for (const line of fs.readFileSync(openerStub.logPath, "utf8").trim().split("\n")) {
			expect(line).toContain(`${UTS_ISSUER}/device`);
		}
		expect(done.stdout).toContain(`${UTS_ISSUER}/device`);
		expect(done.stdout).toContain("Enter code: ABCD-EFGH");
		expect(done.stdout).toContain("Logged in");
		expect(fixture.requests.some(r => r.path === "/device_authorization")).toBe(true);
		expect(fixture.requests.some(r => r.body.includes("device_code"))).toBe(true);
	}, 180_000);

	it("rejects a pending authorize read when the child exits first, and reaps a live RPC child on teardown", async () => {
		const root = TempDir.createSync("omp-kilo-e2e-early-exit-");
		cleanup = async () => {
			await root.remove();
		};
		const agentDir = root.join("agent");
		const env = childEnv(root.join("home"), { PI_CODING_AGENT_DIR: agentDir });
		// The child exits before ever advertising `/authorize`: the pending
		// line read must reject on EOF instead of hanging to the test timeout.
		const short = spawnCli(agentDir, ["--version"], env);
		const shortLines = lineReader(short.stdout);
		await expect(shortLines.nextLine(line => line.startsWith(`${UTS_ISSUER}/authorize?`))).rejects.toThrow(
			"stdout ended",
		);
		await Promise.race([short.exited, Bun.sleep(5_000)]);
		// A live RPC child left running at test end is reaped by the shared
		// `afterEach` teardown (close stdin / terminate / await exited), so
		// an early assertion failure can never leak it.
		spawnCli(agentDir, ["--mode", "rpc", "--no-ui"], env);
		expect(liveChildren.size).toBeGreaterThan(0);
	}, 30_000);

	it("omits the broker-held Kilo row from logout accounts and rejects direct logout by id", async () => {
		const root = TempDir.createSync("omp-kilo-e2e-broker-");
		const agentDir = root.join("agent");
		const token = "broker-e2e-bearer";
		const broker = await startTestBroker(root.join("broker.db"), token, store =>
			store.upsertAuthCredential("kilo", {
				type: "oauth",
				access: inferenceAccess("broker"),
				refresh: "rt-broker",
				expires: Date.now() + 3_600_000,
				accountId: SUB,
				orgId: "org-9",
				orgName: "Org Nine",
				email: "broker@example.com",
				scope: "kilo-gateway:inference kilo-gateway:profile.read",
			}),
		);
		cleanup = async () => {
			await broker[Symbol.asyncDispose]();
			await root.remove();
		};
		const [brokerRow] = broker.store.listAuthCredentials("kilo");
		if (!brokerRow) throw new Error("missing broker kilo row");
		const rpc = spawnCli(agentDir, ["--mode", "rpc", "--no-ui"], {
			...childEnv(root.join("home"), { PI_CODING_AGENT_DIR: agentDir }),
			CI: "true",
			OMP_AUTH_BROKER_URL: broker.url,
			OMP_AUTH_BROKER_TOKEN: token,
			OMP_AUTH_BROKER_SNAPSHOT_TTL_MS: "0",
		});
		const rpcLines = lineReader(rpc.stdout);
		rpc.stdin.write(`${JSON.stringify({ id: 1, type: "get_logout_accounts", providerId: "kilo" })}\n`);
		await rpc.stdin.flush();
		const accounts = await rpcLine(rpcLines, 1);
		expect(accounts.success).toBe(true);
		// The broker-held row is omitted from the actionable list entirely.
		expect((accounts.data?.accounts ?? []).some(account => account.credentialId === brokerRow.id)).toBe(false);
		rpc.stdin.write(`${JSON.stringify({ id: 2, type: "logout", providerId: "kilo", credentialId: brokerRow.id })}\n`);
		await rpc.stdin.flush();
		const logout = await rpcLine(rpcLines, 2);
		expect(logout.success).toBe(false);
		expect(logout.error).toContain("https://uts.kiloapps.io/signin/apps");
		rpc.kill("SIGKILL");
		await rpc.exited;
		// The authoritative broker row remains active and untouched.
		const [remaining] = broker.store.listAuthCredentials("kilo");
		expect(remaining?.id).toBe(brokerRow.id);
		expect(remaining?.credential).toMatchObject({ refresh: "rt-broker" });
	}, 120_000);
});
