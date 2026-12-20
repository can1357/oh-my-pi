import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agyCredentialEnv } from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";

export const provider = "antigravity";
export const agyPath = process.env.AGY_BIN || Bun.which("agy") || `${homedir()}/.local/bin/agy`;
export const accountsRoot = `${homedir()}/.gemini/antigravity-accounts`;
export const accountsFile = `${accountsRoot}/accounts.json`;
export const globalStateDir = `${homedir()}/.gemini/antigravity-cli`;
export const globalConfigDir = `${homedir()}/.gemini/config`;
export const tokenFileNames = [
	"antigravity-oauth-token-unified",
	"antigravity-oauth-token-unified-session",
	"antigravity-oauth-token",
	"antigravity-oauth-token-session",
];

const keys = [
	"PATH",
	"HOME",
	"USER",
	"SHELL",
	"LANG",
	"LC_ALL",
	"TMPDIR",
	"XDG_RUNTIME_DIR",
	"XDG_CONFIG_HOME",
	"DBUS_SESSION_BUS_ADDRESS",
	"SSH_AUTH_SOCK",
	"HTTPS_PROXY",
	"HTTP_PROXY",
	"NO_PROXY",
	"SSL_CERT_FILE",
];
const browserKeys = ["DISPLAY", "WAYLAND_DISPLAY", "XDG_DATA_DIRS", "BROWSER", "WSL_DISTRO_NAME", "WSL_INTEROP"];

export function agyEnv(home = homedir(), browser = false) {
	const env: Record<string, string> = {};
	for (const key of browser ? [...keys, ...browserKeys] : keys) {
		const value = process.env[key];
		if (value) env[key] = value;
	}
	env.HOME = home;
	if (env.XDG_CONFIG_HOME) env.XDG_CONFIG_HOME = join(home, ".config");
	for (const [key, value] of Object.entries(agyCredentialEnv())) env[key] = value;
	return env;
}

export interface AgyRun {
	code: number;
	stdout: string;
	stderr: string;
}

export interface AgyRunOptions {
	home?: string;
	browser?: boolean;
	signal?: AbortSignal;
	timeout?: number;
	cwd?: string;
}

export function agyInvocation(args: string[], home = homedir(), browser = false) {
	const stateDir = join(home, ".gemini", "antigravity-cli");
	const token = join(stateDir, "antigravity-oauth-token-unified");
	const conversations = join(stateDir, "conversations");
	const bwrap = Bun.which("bwrap");
	if (home === homedir() || !bwrap || !existsSync(token) || !existsSync(conversations)) {
		return { cmd: [agyPath, ...args], env: agyEnv(home, browser) };
	}
	if (!existsSync(globalStateDir)) mkdirSync(globalStateDir, { recursive: true, mode: 0o700 });
	return {
		cmd: [bwrap, "--dev-bind", "/", "/", "--bind", stateDir, globalStateDir, "--", agyPath, ...args],
		env: { ...agyEnv(homedir(), browser), ...agyCredentialEnv() },
	};
}

export async function runAgy(args: string[], options: AgyRunOptions = {}): Promise<AgyRun> {
	options.signal?.throwIfAborted();
	const invocation = agyInvocation(args, options.home, options.browser);
	const child = Bun.spawn(invocation.cmd, {
		cwd: options.cwd ?? homedir(),
		env: invocation.env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		signal: options.signal,
		timeout: options.timeout,
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		Bun.readableStreamToText(child.stdout),
		Bun.readableStreamToText(child.stderr),
	]);
	return { code, stdout, stderr };
}

export async function loginStatus(home = homedir(), signal?: AbortSignal): Promise<string | undefined> {
	const result = await runAgy(["login", "--status"], { home, signal, timeout: 10_000 });
	if (result.code === 1) return undefined;
	if (result.code !== 0) throw new Error("Could not read the active agy account.");
	const email = /^Signed in as ([^\s@()]+@[^\s@()]+)(?:\s|$)/m.exec(Bun.stripANSI(result.stdout))?.[1];
	if (!email) throw new Error("Could not identify the account. Check agy login --status.");
	return email.toLowerCase();
}

export async function readAgy(args: string[], home: string, signal?: AbortSignal): Promise<string> {
	const result = await runAgy(args, { home, signal, timeout: 10_000 });
	if (result.code !== 0) throw new Error(`Could not read agy ${args[0] === "usage" ? "usage" : "account details"}.`);
	return result.stdout;
}

export function accountId(email: string) {
	return new Bun.CryptoHasher("sha256").update(email).digest("hex").slice(0, 24);
}
