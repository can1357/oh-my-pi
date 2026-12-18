import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { once } from "node:events";
import * as readline from "node:readline";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { type OAuthCredentials, PASTE_CODE_LOGIN_PROVIDERS } from "@oh-my-pi/pi-ai";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { OAuthCallbackFlow } from "@oh-my-pi/pi-ai/oauth/callback-server";
import * as nativeSchemeCallback from "@oh-my-pi/pi-ai/registry/oauth/native-scheme-callback";
import { runLoginCommand } from "@oh-my-pi/pi-coding-agent/cli/login-cli";
import { MANUAL_REDIRECT_PROMPT, runTerminalOAuthLogin } from "@oh-my-pi/pi-coding-agent/cli/oauth-terminal";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import * as openModule from "@oh-my-pi/pi-coding-agent/utils/open";
import { __saveDirsForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const PROVIDER = "fake-loopback-login";
const LAUNCH_CALLBACK_PROVIDER = "fake-launch-callback-login";
const NATIVE_CALLBACK_PROVIDER = "fake-native-callback-login";
const PASTE_REQUIRED_PROVIDER = "fake-paste-required-login";
const NATIVE_REDIRECT_URI = "fake-oauth://callback";
const AUTH_URL = "https://auth.example.test/authorize";
const HOUR = 3_600_000;

/** A loopback provider outside the paste-code set: its browser ends on an address only this host has. */
class LoopbackFlow extends OAuthCallbackFlow {
	async generateAuthUrl(state: string, redirectUri: string) {
		const url = new URL(AUTH_URL);
		url.searchParams.set("state", state);
		url.searchParams.set("redirect_uri", redirectUri);
		return { url: url.toString() };
	}

	async exchangeToken(code: string): Promise<OAuthCredentials> {
		return { access: `access-${code}`, refresh: `refresh-${code}`, expires: Date.now() + HOUR };
	}
}

type FakeStdin = PassThrough & { isTTY?: boolean; isRaw?: boolean; setRawMode?: (mode: boolean) => void };

describe("omp login host mode", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let stdout: string;
	let stderr: string;
	let waiters: Array<{ text: string; times: number; resolve: () => void }>;
	let undo: Array<() => void>;
	let terminal: { stdin: FakeStdin; rawModes: boolean[] };
	let openPath: Mock<typeof openModule.openPath>;
	let abortLogin: AbortController;
	let restoreDirs: (() => void) | undefined;

	const plain = () => stripVTControlCharacters(stdout);
	const lines = () => plain().split(/\r?\n/);
	const occurrences = (text: string) => plain().split(text).length - 1;

	/** Resolves once the output has shown `text` `times` times: waits for the event, not for a duration. */
	function outputShows(text: string, times = 1): Promise<void> {
		if (occurrences(text) >= times) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		waiters.push({ text, times, resolve });
		return promise;
	}

	/** Replace stdin with a writable stream, reporting (or not) a terminal at both ends. */
	function useTerminal(tty: boolean): typeof terminal {
		const stdin: FakeStdin = new PassThrough();
		const rawModes: boolean[] = [];
		if (tty) {
			stdin.isTTY = true;
			stdin.isRaw = false;
			stdin.setRawMode = mode => {
				rawModes.push(mode);
				stdin.isRaw = mode;
			};
		}
		const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
		const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process, "stdin", { value: stdin, configurable: true, enumerable: true, writable: true });
		Object.defineProperty(process.stdout, "isTTY", { value: tty, configurable: true });
		undo.push(() => {
			if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
			else Reflect.deleteProperty(process, "stdin");
			if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
			else Reflect.deleteProperty(process.stdout, "isTTY");
		});
		terminal = { stdin, rawModes };
		return terminal;
	}

	/** The sign-in request the command printed: where the browser comes back to, and the state it must carry. */
	function signInRequest(): { redirectUri: string; state: string } {
		const line = lines().find(candidate => candidate.startsWith(`${AUTH_URL}?`));
		if (!line) throw new Error(`The output has no sign-in URL:\n${stdout}`);
		const params = new URL(line).searchParams;
		return { redirectUri: params.get("redirect_uri")!, state: params.get("state")! };
	}

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		tempDir = TempDir.createSync("omp-login-host-");
		setAgentDir(tempDir.path());
		authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		vi.spyOn(Settings, "init").mockResolvedValue(Settings.isolated());
		vi.spyOn(sdkModule, "discoverAuthStorage").mockResolvedValue(authStorage);
		vi.spyOn(sdkModule, "loadCliExtensionProviders").mockResolvedValue(undefined);
		vi.spyOn(ModelRegistry.prototype, "refreshProvider").mockResolvedValue(undefined);
		// The command closes the storage it discovered; keep it open to inspect it afterwards.
		vi.spyOn(authStorage, "close").mockImplementation(() => {});
		openPath = vi.spyOn(openModule, "openPath").mockImplementation(() => {});
		stdout = "";
		stderr = "";
		waiters = [];
		undo = [];
		abortLogin = new AbortController();
		vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
			stdout += String(chunk);
			waiters = waiters.filter(waiter => {
				if (occurrences(waiter.text) < waiter.times) return true;
				waiter.resolve();
				return false;
			});
			return true;
		});
		vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
			stderr += String(chunk);
			return true;
		});
		process.exitCode = 0;
		useTerminal(false);
		registerOAuthProvider({
			id: PROVIDER,
			name: "Fake Loopback",
			login: callbacks =>
				new LoopbackFlow({ ...callbacks, signal: abortLogin.signal }, { preferredPort: 0 }).login(),
		});
		registerOAuthProvider({
			id: LAUNCH_CALLBACK_PROVIDER,
			name: "Fake Launch Callback",
			login: callbacks =>
				new LoopbackFlow(
					{ ...callbacks, signal: abortLogin.signal },
					{ preferredPort: 0, callbackPath: "/launch" },
				).login(),
		});
		registerOAuthProvider({
			id: NATIVE_CALLBACK_PROVIDER,
			name: "Fake Native Callback",
			login: callbacks =>
				new LoopbackFlow(
					{ ...callbacks, signal: abortLogin.signal },
					{
						preferredPort: 0,
						redirectUri: NATIVE_REDIRECT_URI,
						manualInputOnly: true,
						nativeScheme: true,
					},
				).login(),
		});
		registerOAuthProvider({
			id: PASTE_REQUIRED_PROVIDER,
			name: "Fake Paste Required",
			login: async callbacks => {
				callbacks.onAuth?.({ url: AUTH_URL });
				const pasted = await callbacks.onManualCodeInput?.();
				return { access: `access-${pasted ?? ""}`, refresh: "", expires: Date.now() + HOUR };
			},
		});
	});

	afterEach(() => {
		abortLogin.abort("test done");
		unregisterOAuthProvider(PROVIDER);
		unregisterOAuthProvider(LAUNCH_CALLBACK_PROVIDER);
		unregisterOAuthProvider(NATIVE_CALLBACK_PROVIDER);
		unregisterOAuthProvider(PASTE_REQUIRED_PROVIDER);
		for (const restore of undo.reverse()) restore();
		vi.restoreAllMocks();
		process.exitCode = 0;
		authStorage.close();
		try {
			restoreDirs?.();
		} finally {
			restoreDirs = undefined;
			tempDir.removeSync();
		}
	});

	// Failure mode: a browser on another machine finishes on a loopback address only this host can see, and
	// omp login waits for a callback that never comes because it offers no way to paste the address back.
	for (const tty of [false, true]) {
		it(`offers the pasted address to a loopback provider and completes the login (${tty ? "terminal" : "piped stdin"})`, async () => {
			useTerminal(tty);
			expect(PASTE_CODE_LOGIN_PROVIDERS.has(PROVIDER)).toBe(false);

			const done = runLoginCommand(PROVIDER);
			await outputShows(MANUAL_REDIRECT_PROMPT);
			const { redirectUri, state } = signInRequest();
			terminal.stdin.write(`${redirectUri}?code=pasted-code&state=${state}\n`);
			await done;

			expect(authStorage.credentials.list(PROVIDER).map(row => row.credential)).toMatchObject([
				{ type: "oauth", access: "access-pasted-code", refresh: "refresh-pasted-code" },
			]);
			expect(lines()).toContain(`Logged in to ${PROVIDER}`);
			if (!tty) expect(lines()).toContain(MANUAL_REDIRECT_PROMPT);
			expect(openPath).toHaveBeenCalledTimes(1);
			expect(stderr).toBe("");
			expect(process.exitCode).toBe(0);
		});
	}

	// Failure mode: the shared default prompt leaves the next piped output glued to the prompt line.
	it("keeps the default paste-code prompt output on its own line when stdin is piped", async () => {
		let pasted: string | undefined;
		vi.spyOn(authStorage.oauth, "login").mockImplementation(async (_provider, ctrl) => {
			pasted = await ctrl.onManualCodeInput?.();
			return { type: "oauth" };
		});
		const rl = readline.createInterface({ input: terminal.stdin, output: process.stdout });
		try {
			const done = runTerminalOAuthLogin(rl, authStorage, "anthropic");
			await outputShows(MANUAL_REDIRECT_PROMPT);
			const address = "http://localhost:54545/callback?code=abc&state=s1";
			terminal.stdin.write(`${address}\n`);
			await done;
			expect(pasted).toBe(address);
			expect(plain()).toBe(`${MANUAL_REDIRECT_PROMPT}\n`);
		} finally {
			rl.close();
		}
	});

	// Failure mode: stdin closes before the browser redirects, and the pending paste prompt cancels a loopback
	// login that could still finish or leaves the callback server stopped.
	for (const tty of [false, true]) {
		it(`keeps waiting for the loopback callback after stdin closes before the redirect (${tty ? "terminal" : "piped stdin"})`, async () => {
			const { stdin, rawModes } = useTerminal(tty);
			const done = runLoginCommand(PROVIDER);
			await outputShows(MANUAL_REDIRECT_PROMPT);
			const { redirectUri, state } = signInRequest();
			const ended = once(stdin, "end");
			stdin.end();
			await ended;
			const response = await fetch(`${redirectUri}?code=callback-after-eof&state=${state}`);
			expect(response.status).toBe(200);
			await done;

			expect(authStorage.credentials.list(PROVIDER).map(row => row.credential)).toMatchObject([
				{ access: "access-callback-after-eof" },
			]);
			expect(lines()).toContain(`Logged in to ${PROVIDER}`);
			expect(stderr).toBe("");
			expect(process.exitCode).toBe(0);
			if (tty) {
				expect(rawModes.at(-1)).toBe(false);
				expect(stdin.isRaw).toBe(false);
			}
		});
	}

	// The `/launch` callback occupies the shortcut route, so launchUrl is undefined even though the
	// loopback server can still finish the login after stdin closes.
	it("keeps waiting for a `/launch` callback after stdin EOF", async () => {
		expect(PASTE_CODE_LOGIN_PROVIDERS.has(LAUNCH_CALLBACK_PROVIDER)).toBe(false);
		const { stdin } = terminal;
		const done = runLoginCommand(LAUNCH_CALLBACK_PROVIDER);
		await outputShows(MANUAL_REDIRECT_PROMPT);
		const { redirectUri, state } = signInRequest();
		expect(new URL(redirectUri).pathname).toBe("/launch");
		const ended = once(stdin, "end");
		stdin.end();
		await ended;
		const response = await fetch(`${redirectUri}?code=launch-callback-after-eof&state=${state}`);
		expect(response.status).toBe(200);
		await done;

		expect(authStorage.credentials.list(LAUNCH_CALLBACK_PROVIDER).map(row => row.credential)).toMatchObject([
			{ access: "access-launch-callback-after-eof" },
		]);
		expect(process.exitCode).toBe(0);
	});

	// A native-scheme receiver can finish a manual-input-only flow without any loopback server.
	it("keeps waiting for a native callback after stdin EOF", async () => {
		expect(PASTE_CODE_LOGIN_PROVIDERS.has(NATIVE_CALLBACK_PROVIDER)).toBe(false);
		const callback = Promise.withResolvers<string>();
		vi.spyOn(nativeSchemeCallback, "createNativeSchemeCallbackReceiver").mockResolvedValue({
			waitForCallback: () => callback.promise,
			dispose: async () => {},
		});
		const { stdin } = terminal;
		const done = runLoginCommand(NATIVE_CALLBACK_PROVIDER);
		await outputShows(MANUAL_REDIRECT_PROMPT);
		const { state } = signInRequest();
		const ended = once(stdin, "end");
		stdin.end();
		await ended;
		callback.resolve(`${NATIVE_REDIRECT_URI}?code=native-callback-after-eof&state=${state}`);
		await done;

		expect(authStorage.credentials.list(NATIVE_CALLBACK_PROVIDER).map(row => row.credential)).toMatchObject([
			{ access: "access-native-callback-after-eof" },
		]);
		expect(process.exitCode).toBe(0);
	});

	// Failure mode: a custom flow that requires the pasted code has no active callback to finish after EOF,
	// so stdin closing must fail the login instead of leaving it waiting for the flow's own timeout.
	it("fails a paste-required custom flow when stdin closes instead of dropping the prompt", async () => {
		expect(PASTE_CODE_LOGIN_PROVIDERS.has(PASTE_REQUIRED_PROVIDER)).toBe(false);
		const done = runLoginCommand(PASTE_REQUIRED_PROVIDER);
		await outputShows(MANUAL_REDIRECT_PROMPT);
		const ended = once(terminal.stdin, "end");
		terminal.stdin.end();
		await ended;
		await done;

		expect(authStorage.credentials.list(PASTE_REQUIRED_PROVIDER)).toEqual([]);
		expect(stripVTControlCharacters(stderr)).toContain("Login failed: Login cancelled");
		expect(process.exitCode).toBe(1);
	});

	// Failure mode: the paste prompt stays up and wins the terminal after the browser on this machine already
	// finished, or raw mode is left on.
	for (const tty of [false, true]) {
		it(`still completes through the loopback callback and drops the pending paste prompt (${tty ? "terminal" : "piped stdin"})`, async () => {
			const { stdin, rawModes } = useTerminal(tty);
			const done = runLoginCommand(PROVIDER);
			await outputShows(MANUAL_REDIRECT_PROMPT);
			const { redirectUri, state } = signInRequest();
			const response = await fetch(`${redirectUri}?code=callback-code&state=${state}`);
			expect(response.status).toBe(200);
			await done;

			expect(authStorage.credentials.list(PROVIDER).map(row => row.credential)).toMatchObject([
				{ access: "access-callback-code" },
			]);
			expect(lines()).toContain(`Logged in to ${PROVIDER}`);
			expect(stderr).toBe("");
			expect(process.exitCode).toBe(0);
			if (tty) {
				expect(rawModes.at(-1)).toBe(false);
				expect(stdin.isRaw).toBe(false);
			}
		});
	}
});
