import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { getBrowserProfilesDir, isRecord, untilAborted } from "@oh-my-pi/pi-utils";
import type { Socket } from "bun";
import type { Browser, Page, Target } from "puppeteer-core";
import { throwIfAborted } from "../tool-errors";
import { ToolError } from "../tool-errors";
import { browserConnection, isPuppeteerTimeout, privateTargetId, targetIdForPage } from "./launch";

const ATTACH_TARGET_SKIP_PATTERN =
	/request[\s_-]?handler|devtools|background[\s_-]?(?:page|host)|service[\s_-]?worker/i;

/**
 * Allocate an unused TCP port on 127.0.0.1 by binding to port 0 and reading
 * back the kernel-assigned port. There's a small race between close and the
 * subsequent bind in the launched app, but Chromium's listener will retry.
 */
export async function findFreeCdpPort(): Promise<number> {
	const { promise, resolve, reject } = Promise.withResolvers<number>();
	const server = net.createServer();
	server.unref();
	server.once("error", reject);
	server.listen(0, "127.0.0.1", () => {
		const addr = server.address();
		if (addr && typeof addr === "object" && typeof addr.port === "number") {
			const port = addr.port;
			server.close(closeErr => (closeErr ? reject(closeErr) : resolve(port)));
		} else {
			server.close();
			reject(new Error("Failed to allocate ephemeral CDP port"));
		}
	});
	return promise;
}

/** Status line plus body of a {@link probeCdpResponse} answer. */
export interface CdpProbeResponse {
	status: number;
	body: string;
}

interface RawGetOptions {
	timeoutMs: number;
	signal?: AbortSignal;
	/** Resolve after the body arrives (Content-Length or peer close) instead of on the status line. */
	readBody: boolean;
}

/**
 * Loopback HTTP/1.1 GET that never routes through a proxy. Resolves null when
 * the endpoint is unreachable, aborted, malformed, or slow past `timeoutMs`.
 *
 * Chrome's DevTools endpoint listens on loopback and speaks plain HTTP/1.1.
 * Both `fetch` and Bun's `node:http` honor `HTTP_PROXY`/`HTTPS_PROXY` and
 * forward even `127.0.0.1` requests to the proxy unless `NO_PROXY` covers them,
 * so a local proxy that 502s internal addresses makes a healthy daemon look
 * dead and the CDP readiness checks tear it down (issue #8567). Talking to the
 * socket over raw TCP sidesteps proxy env entirely.
 */
async function rawHttpGet(url: string, opts: RawGetOptions): Promise<CdpProbeResponse | null> {
	let target: URL;
	try {
		target = new URL(url);
	} catch {
		return null;
	}
	if (opts.signal?.aborted) return null;
	const port = target.port ? Number(target.port) : 80;
	const requestPath = `${target.pathname}${target.search}` || "/";
	const { promise, resolve } = Promise.withResolvers<CdpProbeResponse | null>();
	let socket: Socket<undefined> | undefined;
	let settled = false;
	const finish = (response: CdpProbeResponse | null) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		opts.signal?.removeEventListener("abort", onAbort);
		try {
			socket?.end();
		} catch {
			// socket already torn down
		}
		resolve(response);
	};
	const onAbort = () => finish(null);
	const timer = setTimeout(() => finish(null), opts.timeoutMs);
	opts.signal?.addEventListener("abort", onAbort, { once: true });
	let buffered = "";
	let status: number | null = null;
	// Offset of the header/body separator once the header block is complete.
	let headerEnd = -1;
	let contentLength: number | null = null;
	const bodySoFar = () => buffered.slice(headerEnd + 4);
	try {
		socket = await Bun.connect({
			hostname: target.hostname,
			port,
			socket: {
				open(s) {
					s.write(`GET ${requestPath} HTTP/1.1\r\nHost: ${target.hostname}:${port}\r\nConnection: close\r\n\r\n`);
				},
				data(_s, chunk) {
					buffered += chunk.toString("latin1");
					if (status === null) {
						const match = /^HTTP\/\d(?:\.\d)? (\d{3})/.exec(buffered);
						if (!match) return;
						status = Number(match[1]);
						if (!opts.readBody) {
							finish({ status, body: "" });
							return;
						}
					}
					if (headerEnd === -1) {
						headerEnd = buffered.indexOf("\r\n\r\n");
						if (headerEnd === -1) return;
						const lengthHeader = /\r\ncontent-length:\s*(\d+)/i.exec(buffered.slice(0, headerEnd));
						contentLength = lengthHeader ? Number(lengthHeader[1]) : null;
					}
					if (contentLength !== null && bodySoFar().length >= contentLength) {
						finish({ status, body: bodySoFar().slice(0, contentLength) });
					}
				},
				error() {
					finish(null);
				},
				close() {
					// Without Content-Length the peer's close delimits the body.
					finish(status !== null && headerEnd !== -1 ? { status, body: bodySoFar() } : null);
				},
			},
		});
	} catch {
		finish(null);
	}
	return promise;
}

/**
 * Proxy-proof loopback probe resolving to the response status code, or null
 * when the endpoint is unreachable, aborted, malformed, or slow past `timeoutMs`.
 */
export async function probeCdpStatus(
	url: string,
	opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<number | null> {
	const response = await rawHttpGet(url, { ...opts, readBody: false });
	return response?.status ?? null;
}

/**
 * Proxy-proof loopback probe that also reads the response body (for endpoints
 * whose non-2xx answer carries state, like the relay's 503). Null on the same
 * conditions as {@link probeCdpStatus}.
 */
export function probeCdpResponse(
	url: string,
	opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<CdpProbeResponse | null> {
	return rawHttpGet(url, { ...opts, readBody: true });
}

/** Poll `${cdpUrl}/json/version` until it responds with 200, with abort + timeout support. */
export async function waitForCdp(cdpUrl: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	const probeUrl = `${cdpUrl.replace(/\/+$/, "")}/json/version`;
	let lastStatus: number | null = null;
	while (Date.now() < deadline) {
		throwIfAborted(signal);
		const status = await probeCdpStatus(probeUrl, { timeoutMs: 2000, signal });
		if (status !== null && status >= 200 && status < 300) return;
		lastStatus = status;
		await Bun.sleep(150);
	}
	throwIfAborted(signal);
	throw new ToolError(
		`Timed out waiting for CDP endpoint ${cdpUrl}${lastStatus !== null ? `: HTTP ${lastStatus}` : ""}`,
	);
}

/**
 * Pull a `--remote-debugging-port=<n>` value out of an argv array (Chromium
 * accepts both `--flag=value` and `--flag value`). Returns null if absent or
 * malformed.
 */
function findCdpPortInArgs(args: string[]): number | null {
	for (const arg of args) {
		const m = /^--remote-debugging-port=(\d+)$/.exec(arg);
		if (m) {
			const port = Number.parseInt(m[1]!, 10);
			if (Number.isFinite(port) && port > 0) return port;
		}
	}
	for (let i = 0; i < args.length - 1; i++) {
		if (args[i] === "--remote-debugging-port") {
			const port = Number.parseInt(args[i + 1]!, 10);
			if (Number.isFinite(port) && port > 0) return port;
		}
	}
	return null;
}

export function findUserDataDirInArgs(args: string[] | undefined): string | null {
	if (!args) return null;
	let result: string | null = null;
	const inlinePrefix = "--user-data-dir=";
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg.startsWith(inlinePrefix)) {
			result = arg.length > inlinePrefix.length ? arg.slice(inlinePrefix.length) : null;
			continue;
		}
		if (arg !== "--user-data-dir") continue;
		const value = args[index + 1];
		result = value !== undefined && value.length > 0 && !value.startsWith("--") ? value : null;
		if (result !== null) index++;
	}
	return result;
}

/**
 * Executable basenames of Chromium-family browsers (release channels and
 * vendor suffixes included), as opposed to Electron apps that also speak CDP.
 * Matched against the basename without `.exe`.
 */
const CHROMIUM_BROWSER_BASENAME =
	/^(?:google[ -]chrome|chrome|chromium|microsoft[ -]edge|msedge|brave|vivaldi|opera|thorium|ungoogled[ -]chromium)(?:[ -](?:beta|dev|canary|unstable|stable|nightly|snapshot|browser|gx|for[ -]testing))*$/i;
const CHROMIUM_FLATPAK_IDS: Record<string, true> = {
	"com.google.Chrome": true,
	"org.chromium.Chromium": true,
	"io.github.ungoogled_software.ungoogled_chromium": true,
};
/** Whether an app executable is a Chromium browser rather than an Electron application. */
export function isChromiumBrowserExecutable(exe: string): boolean {
	const base = path.basename(exe).replace(/\.exe$/i, "");
	return CHROMIUM_BROWSER_BASENAME.test(base) || Object.hasOwn(CHROMIUM_FLATPAK_IDS, base);
}

/** Canonicalize the caller's Chromium profile switch for both reuse and launch, without adding launch defaults. */
export function normalizeAppArgs(exe: string, appArgs: string[] | undefined, cwd = process.cwd()): string[] {
	const args = appArgs ?? [];
	if (!isChromiumBrowserExecutable(exe)) return args;
	const profile = findUserDataDirInArgs(args);
	if (profile === null) return args;
	// Chromium accepts switch values as --name=value, not a separate argv item.
	const normalized: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--user-data-dir") {
			if (args[index + 1] && !args[index + 1]!.startsWith("--")) index++;
		} else if (!arg.startsWith("--user-data-dir=")) {
			normalized.push(arg);
		}
	}
	normalized.push(`--user-data-dir=${path.resolve(cwd, profile)}`);
	return normalized;
}

/** Chrome 136+ ignores the debugging port on its default profile. Reuse and launch must pick the same isolated profile. */
function defaultChromiumProfile(exe: string): string {
	const slug = path
		.basename(exe)
		.replace(/\.exe$/i, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-");
	const hash = Bun.hash.wyhash(exe).toString(16).padStart(16, "0");
	return path.join(getBrowserProfilesDir(), `${slug}-${hash}`);
}

/** The profile omp owns for a spawned Chromium given no `--user-data-dir` of the caller's; null otherwise. */
export function ownedChromiumProfile(exe: string, appArgs: string[]): string | null {
	return isChromiumBrowserExecutable(exe) && findUserDataDirInArgs(appArgs) === null
		? defaultChromiumProfile(exe)
		: null;
}

/**
 * Caps Chromium's HTTP cache and its compiled-script cache at 100 MB each, in a profile omp keeps between launches.
 * Chromium otherwise sizes them from the free disk space, and omp keeps one profile per project and per `app` browser.
 * Cookies and site storage are not caches and stay as they are. None on Windows: Chromium's cache there is emptied at
 * the next start, not trimmed, once it has gone over a cap.
 */
export function keptProfileCacheArgs(platform: NodeJS.Platform = process.platform): string[] {
	return platform === "win32" ? [] : [`--disk-cache-size=${100 * 1024 * 1024}`];
}

/** A caller's own cache size or folder, in either switch prefix Chromium accepts. */
const CALLER_CACHE_ARG = /^--?disk-cache-(?:size|dir)(?:=|$)/;

/** Switches for a new process only. A running app need not have these defaults to be driven over CDP. */
export function buildSpawnArgs(exe: string, appArgs: string[]): string[] {
	const launchArgs = [...appArgs];
	if (!appArgs.includes("--allow-file-access-from-files")) launchArgs.push("--allow-file-access-from-files");
	const owned = ownedChromiumProfile(exe, appArgs);
	if (owned === null) return launchArgs;
	// Skip first-run tabs and keychain prompts on omp's profile. A caller-supplied profile keeps the
	// real keystore: its existing cookies are encrypted with that key.
	for (const flag of ["--no-first-run", "--no-default-browser-check", "--use-mock-keychain"]) {
		if (!appArgs.includes(flag)) launchArgs.push(flag);
	}
	if (!appArgs.some(arg => arg.startsWith("--password-store"))) launchArgs.push("--password-store=basic");
	// `--disk-cache-dir` moves both caches to a folder of the caller's, which is not omp's to trim.
	if (!appArgs.some(arg => CALLER_CACHE_ARG.test(arg))) launchArgs.push(...keptProfileCacheArgs());
	launchArgs.push(`--user-data-dir=${owned}`);
	return launchArgs;
}

function normalizeUserDataDir(userDataDir: string): string {
	const normalized = path.resolve(userDataDir);
	return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** One-shot probe: returns true when `/json/version` answers 200 within the timeout. */
async function probeCdpAt(port: number, signal?: AbortSignal): Promise<boolean> {
	const status = await probeCdpStatus(`http://127.0.0.1:${port}/json/version`, { timeoutMs: 1500, signal });
	return status !== null && status >= 200 && status < 300;
}

/**
 * Resolve a distro wrapper script to its exec target (e.g.
 * /opt/google/chrome/google-chrome is bash ending in
 * `exec -a "$0" "$HERE/chrome" "$@"` with $HERE = dirname of the wrapper, and
 * /usr/bin/google-chrome-stable execs the absolute /opt/google/chrome/google-chrome).
 * Scans line-by-line for the final `exec ...` command so helper invocations are never
 * mistaken for the application, then follows wrappers up the chain. An absolute target
 * is followed only when it names a Chromium browser, never `env` or `flatpak`. Returns null for
 * binaries and wrappers without a resolvable exec command. Size-guarded so real
 * binaries are never read into memory.
 */
async function resolveWrapperTarget(wrapperPath: string): Promise<string | null> {
	if (process.platform !== "linux") return null;
	const execRegex =
		/^\s*exec\s+(?:-a\s+(?:"[^"]*"|'[^']*'|\S+)\s+)?(?:"([^"]+)"|'([^']+)'|((?:\$\{HERE\}|[^\s"'`;}])+))/;
	let current = wrapperPath;
	let target: string | null = null;
	for (let hop = 0; hop < 4; hop++) {
		const stat = await fs.stat(current).catch(() => null);
		if (!stat || !stat.isFile() || stat.size > 65_536) break;
		const content = await Bun.file(current)
			.text()
			.catch(() => null);
		if (!content || content.charCodeAt(0) === 0x7f) break;
		// The last eligible target wins, so a fallback `exec` of another program never replaces the browser.
		const next = content.split("\n").reduce<string | null>((found, line) => {
			const match = execRegex.exec(line);
			const word = match?.[1] ?? match?.[2] ?? match?.[3];
			if (!word) return found;
			const relative = /^\$(?:\{HERE\}|HERE)\/(.+)$/.exec(word)?.[1];
			if (relative) return relative;
			return word.startsWith("/") && isChromiumBrowserExecutable(word) ? word : found;
		}, null);
		if (!next) break;
		const resolved = next.startsWith("/") ? next : path.join(path.dirname(current), next);
		target = await fs.realpath(resolved).catch(() => resolved);
		current = target;
	}
	return target;
}

/**
 * Normalize candidate argv for kernels that serve /proc/<pid>/cmdline
 * space-joined instead of NUL-separated. A glued first word (the whole
 * command line in argv[0]) would otherwise hide --user-data-dir and
 * --remote-debugging-port from the matchers below.
 */
function normalizeCandidateArgs(args: string[]): string[] {
	if (args.length !== 1 || !args[0]!.includes(" --")) return args;
	const word = args[0]!;
	const split = word.trim().split(/\s+/);
	if (split.length <= 1) return args;

	// Invariant: ungluing is only safe when splitting preserves exact argument
	// boundaries without corrupting switch values (e.g. splitting a profile path
	// containing spaces into multiple argv elements, which risks cross-profile reuse).
	// Every --user-data-dir flag must re-parse to the identical value.
	const flagRegex = /(?:^|\s)--user-data-dir(?:=(.*?)|(?:\s+(.*?))?)(?=\s--|$)/g;
	const rawMatches = [...word.trim().replace(/\s+/g, " ").matchAll(flagRegex)];
	if (rawMatches.length > 0) {
		let matchIndex = 0;
		for (let i = 0; i < split.length; i++) {
			const arg = split[i]!;
			if (arg.startsWith("--user-data-dir=")) {
				const expected = rawMatches[matchIndex]?.[1] ?? rawMatches[matchIndex]?.[2] ?? "";
				const actual = findUserDataDirInArgs(split.slice(i, i + 1));
				if (actual !== expected) return args;
				matchIndex++;
			} else if (arg === "--user-data-dir") {
				const expected = rawMatches[matchIndex]?.[1] ?? rawMatches[matchIndex]?.[2] ?? "";
				const actual = findUserDataDirInArgs(split.slice(i, i + 2));
				if (actual !== expected) return args;
				matchIndex++;
				i++;
			}
		}
		if (matchIndex !== rawMatches.length) return args;
	}

	return split;
}

/**
 * The live Chromium-family browser holding a profile, whatever executable it
 * runs: a compiled launcher (Arch's /usr/bin/chromium) execs a binary whose
 * path neither realpath nor {@link resolveWrapperTarget} can derive. POSIX
 * Chromium links `<profile>/SingletonLock` to `<hostname>-<pid>`; the owner must
 * still name the profile in its argv, so a stale lock whose pid was recycled is ignored.
 */
export async function findProfileLockOwner(
	userDataDir: string,
): Promise<{ owner: Process; executable: string } | null> {
	const normalizedUserDataDir = normalizeUserDataDir(userDataDir);
	const lock = await fs.readlink(path.join(normalizedUserDataDir, "SingletonLock")).catch(() => null);
	const match = lock ? /^(.+)-(\d+)$/.exec(lock) : null;
	if (!match || match[1] !== os.hostname()) return null;
	const owner = Process.fromPid(Number(match[2]));
	if (!owner || owner.status() !== ProcessStatus.Running) return null;
	let args: string[];
	try {
		args = normalizeCandidateArgs(owner.args());
	} catch {
		return null;
	}
	const executable = args[0];
	if (!executable || !isChromiumBrowserExecutable(executable)) return null;
	const profile = findUserDataDirInArgs(args);
	return profile !== null && path.isAbsolute(profile) && normalizeUserDataDir(profile) === normalizedUserDataDir
		? { owner, executable }
		: null;
}

/**
 * Return a reusable CDP endpoint for `exe`, or null when no instance is
 * running. Refuse to replace an occupied instance unless the caller can
 * launch an isolated profile.
 */
export async function findReusableCdp(
	exe: string,
	options: { signal?: AbortSignal; appArgs?: string[] } = {},
): Promise<{ cdpUrl: string; pid: number } | null> {
	const isChromium = isChromiumBrowserExecutable(exe);
	const requestedUserDataDir =
		findUserDataDirInArgs(options.appArgs) ?? (isChromium ? defaultChromiumProfile(exe) : null);
	const normalizedRequestedUserDataDir =
		requestedUserDataDir !== null && path.isAbsolute(requestedUserDataDir)
			? normalizeUserDataDir(requestedUserDataDir)
			: null;
	// Process paths use the executable real path, not its launcher symlink. A distro
	// wrapper script defeats realpath, so resolve through the wrapper exec target
	// for Chromium-family browsers on Linux.
	const executablePath = await fs.realpath(exe).catch(() => exe);
	const wrapperTarget = process.platform === "linux" && isChromium ? await resolveWrapperTarget(executablePath) : null;
	const candidates = Process.fromPath(wrapperTarget ?? executablePath).filter(
		candidate => candidate.status() === ProcessStatus.Running,
	);
	if (isChromium && normalizedRequestedUserDataDir !== null) {
		const holder = await findProfileLockOwner(normalizedRequestedUserDataDir);
		if (holder && !candidates.some(candidate => candidate.pid === holder.owner.pid)) {
			// Adopt only the requested browser under another path; a different browser
			// on this profile is not what the caller asked for.
			const [holderName, ...names] = [holder.executable, exe, executablePath, wrapperTarget ?? exe].map(file =>
				path.basename(file).replace(/\.exe$/i, ""),
			);
			if (!names.includes(holderName!)) {
				throw new ToolError(
					`Cannot launch ${path.basename(exe)} because its profile ${requestedUserDataDir} is held by another browser, ${holder.executable} (pid ${holder.owner.pid}). Close that browser, choose another --user-data-dir, or pass its CDP endpoint URL as app.`,
				);
			}
			candidates.push(holder.owner);
		}
	}
	const candidateArgs: string[][] = [];
	let hasUnreadableCandidate = false;
	for (const process of candidates) {
		let args: string[];
		try {
			args = normalizeCandidateArgs(process.args());
		} catch {
			hasUnreadableCandidate = true;
			continue;
		}
		candidateArgs.push(args);
		const candidateProfile = findUserDataDirInArgs(args);
		if (
			requestedUserDataDir !== null &&
			(normalizedRequestedUserDataDir === null ||
				candidateProfile === null ||
				!path.isAbsolute(candidateProfile) ||
				normalizeUserDataDir(candidateProfile) !== normalizedRequestedUserDataDir)
		) {
			continue;
		}
		const port = findCdpPortInArgs(args);
		if (port === null) continue;
		if (await probeCdpAt(port, options.signal)) {
			const running = new Set(args.slice(1));
			const missing = (options.appArgs ?? []).filter(
				arg =>
					!running.has(arg) && !arg.startsWith("--user-data-dir") && !arg.startsWith("--remote-debugging-port"),
			);
			if (missing.length > 0) {
				const name = path.basename(exe);
				throw new ToolError(
					`${name} (pid ${process.pid}) is already running on this profile without the requested args ${missing.join(" ")}; Chromium cannot apply new args to a running process. Quit it and open again, or pass a different --user-data-dir.`,
				);
			}
			return { cdpUrl: `http://127.0.0.1:${port}`, pid: process.pid };
		}
	}
	const canLaunchIsolatedProfile =
		normalizedRequestedUserDataDir !== null &&
		!hasUnreadableCandidate &&
		candidateArgs.every(args => {
			const existingUserDataDir = findUserDataDirInArgs(args);
			return (
				existingUserDataDir === null ||
				(path.isAbsolute(existingUserDataDir) &&
					normalizeUserDataDir(existingUserDataDir) !== normalizedRequestedUserDataDir)
			);
		});
	if (!canLaunchIsolatedProfile && candidates.length > 0) {
		const name = path.basename(exe);
		throw new ToolError(
			`Cannot launch ${name} because it is already running without a reusable CDP endpoint. Close ${name}, relaunch it with --remote-debugging-port, or pass its CDP endpoint URL as app.`,
		);
	}
	return null;
}

export interface PickTargetOptions {
	matcher?: string;
	/** Relay /json endpoint; enables metadata-first target selection. */
	relayJson?: string;
	signal?: AbortSignal;
}

const PAGE_ATTACH_TIMEOUT_MS = 10_000;
const FRAME_READY_TIMEOUT_MS = 8_000;
const FRAME_READY_POLL_MS = 120;
const RELAY_JSON_TIMEOUT_MS = 3_000;
// A tab opened outside omp reaches the relay's /json, and gets its URL, a few ms after Chrome reports it created.
const RELAY_MATCH_SETTLE_MS = 2_000;
const RELAY_MATCH_POLL_MS = 100;
const recoveredRelayTargets = new WeakSet<Target>();

async function abortable<T>(signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
	try {
		return await untilAborted(signal, operation);
	} catch (error) {
		throwIfAborted(signal);
		throw error;
	}
}

interface RelayJsonEntry {
	id: string;
	type: string;
	title: string;
	url: string;
	active?: string;
	discarded?: string;
}

/** Attach to one target under a deadline; unresponsive targets resolve to null. */
export async function attachPageWithTimeout(
	target: Target,
	timeoutMs = PAGE_ATTACH_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<Page | null> {
	throwIfAborted(signal);
	const timeout = Promise.withResolvers<Page | null>();
	const timer = setTimeout(() => timeout.resolve(null), timeoutMs);
	try {
		return await untilAborted(signal, () => {
			const page = Promise.resolve()
				.then(() => target.page())
				.then(value => value ?? null)
				.catch(() => null);
			return Promise.race([page, timeout.promise]);
		});
	} catch {
		throwIfAborted(signal);
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Puppeteer throws "Requesting main frame too early!" when a Page's
 * frameTree has not arrived yet — common right after adopting a relay tab
 * whose CDP session was synthesized. Poll until mainFrame serves or the
 * deadline passes.
 */
export async function waitForMainFrame(
	page: Page,
	timeoutMs = FRAME_READY_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		throwIfAborted(signal);
		try {
			page.url();
			return true;
		} catch (err) {
			if (!/too early/i.test(err instanceof Error ? err.message : String(err))) return false;
		}
		if (Date.now() >= deadline) return false;
		try {
			await untilAborted(signal, () => Bun.sleep(FRAME_READY_POLL_MS));
		} catch (error) {
			throwIfAborted(signal);
			throw error;
		}
	}
}
async function fetchRelayEntries(
	relayJson: string,
	signal?: AbortSignal,
	timeoutMs = RELAY_JSON_TIMEOUT_MS,
): Promise<RelayJsonEntry[] | null> {
	try {
		const res = await probeCdpResponse(`${relayJson.replace(/\/$/, "")}/json`, {
			timeoutMs,
			signal,
		});
		if (!res || res.status < 200 || res.status >= 300) return null;
		const body: unknown = JSON.parse(Buffer.from(res.body, "latin1").toString("utf8"));
		return Array.isArray(body) ? (body as RelayJsonEntry[]) : null;
	} catch {
		throwIfAborted(signal);
		return null;
	}
}

/** A relay page `target` may pick: not discarded by Chrome, and not internal (devtools, service workers…). */
function isAdoptableRelayEntry(entry: RelayJsonEntry): boolean {
	return (
		entry.discarded !== "true" &&
		!ATTACH_TARGET_SKIP_PATTERN.test(entry.url) &&
		!ATTACH_TARGET_SKIP_PATTERN.test(entry.title)
	);
}

/** A page of a CDP browser (the relay's Chrome, an attached endpoint) as `browser.targets()` lists it: its `target` (the URL) adopts it. */
export interface CdpTarget {
	/** The page URL, as `target` takes it (a URL/title substring). */
	target: string;
	title: string;
	url: string;
	/** Whether it is the active tab of its Chrome window; only the relay reports it. */
	shown?: boolean;
	/** The relay listing the page, when several run: one per Chrome profile with the omp extension. */
	relay?: string;
}

/** The adoptable pages among CDP `/json` entries; malformed, discarded, and internal entries are skipped. */
export function cdpTargets(entries: readonly unknown[]): CdpTarget[] {
	return cdpTargetEntries(entries).map(entry => entry.target);
}

/**
 * {@link cdpTargets} with each page's target id. The omp relay derives it from the extension's instance, the
 * browser run and Chrome's tab id, so every relay a Chrome profile is linked to names the same tab by the same id.
 */
function cdpTargetEntries(entries: readonly unknown[]): Array<{ id: string; target: CdpTarget }> {
	const targets: Array<{ id: string; target: CdpTarget }> = [];
	for (const raw of entries) {
		if (!isRecord(raw) || raw.type !== "page" || typeof raw.url !== "string") continue;
		const entry: RelayJsonEntry = {
			id: typeof raw.id === "string" ? raw.id : "",
			type: raw.type,
			url: raw.url,
			title: typeof raw.title === "string" ? raw.title : "",
			active: typeof raw.active === "string" ? raw.active : undefined,
			discarded: typeof raw.discarded === "string" ? raw.discarded : undefined,
		};
		if (!isAdoptableRelayEntry(entry)) continue;
		const target: CdpTarget = { target: entry.url, title: entry.title, url: entry.url };
		if (entry.active !== undefined) target.shown = entry.active === "true";
		targets.push({ id: entry.id, target });
	}
	return targets;
}

/** The `browser.targets()` listing: `<source> (adopt one …):` then `- "Title" https://… (active)`. */
export function describeCdpTargets(targets: readonly CdpTarget[], source: string): string {
	if (targets.length === 0) return `${source}: none to adopt.`;
	const list = targets
		.map(entry => `- ${JSON.stringify(entry.title)} ${entry.url}${entry.shown ? " (active)" : ""}`)
		.join("\n");
	return `${source} (adopt one with target set to its URL or a title substring):\n${list}`;
}

/** The pages of the CDP browser at `cdpUrl` (its HTTP discovery endpoint, the relay's included) `target` can adopt. */
export async function listCdpTargets(cdpUrl: string, signal?: AbortSignal): Promise<CdpTarget[]> {
	return (await listCdpTargetEntries(cdpUrl, signal)).map(entry => entry.target);
}

/** {@link listCdpTargets} with each page's target id, by which pages several relays list are told apart. */
export async function listCdpTargetEntries(
	cdpUrl: string,
	signal?: AbortSignal,
): Promise<Array<{ id: string; target: CdpTarget }>> {
	const entries = await fetchRelayEntries(cdpUrl, signal);
	if (!entries) throw new ToolError(`The browser at ${cdpUrl} did not list its pages (GET /json failed).`);
	return cdpTargetEntries(entries);
}

/**
 * The pages of several relays' listings, in order, each Chrome tab once: a Chrome profile linked to more than one
 * relay (a side panel's besides its discovery relay) lists every tab in each, under the same target id. A tab stays
 * with the first relay listing it.
 */
export function dedupeRelayTargets<T extends { targets: Array<{ id: string; target: CdpTarget }> }>(
	listings: readonly T[],
): Array<T & { pages: CdpTarget[] }> {
	const seen = new Set<string>();
	return listings.map(listing => ({
		...listing,
		pages: listing.targets
			.filter(({ id }) => {
				if (!id) return true;
				if (seen.has(id)) return false;
				seen.add(id);
				return true;
			})
			.map(({ target }) => target),
	}));
}

/**
 * The first relay in `cdpUrls` whose Chrome has an adoptable page matching `matcher` (a target id, a URL or a title
 * substring, as `target` takes one), or null when none lists one. Discarded and internal pages do not count: the
 * listing hides them, and a match there would send the open to a relay that then refuses the page. A relay that
 * does not answer is passed over.
 */
export async function findRelayForTarget(
	cdpUrls: readonly string[],
	matcher: string,
	signal?: AbortSignal,
): Promise<string | null> {
	const listings = await Promise.all(cdpUrls.map(cdpUrl => fetchRelayEntries(cdpUrl, signal)));
	const lists = (matches: (entry: RelayJsonEntry, matcher: string) => boolean) =>
		listings.findIndex(entries =>
			entries?.some(entry => entry.type === "page" && isAdoptableRelayEntry(entry) && matches(entry, matcher)),
		);
	const exact = lists(namesExactly);
	const index = exact >= 0 ? exact : lists(relayEntryMatches);
	return index < 0 ? null : (cdpUrls[index] ?? null);
}

/**
 * Whether `matcher` names the page exactly, by its target id or its full URL (the `target` `browser.targets()` lists).
 * An exact name outranks substring hits, so a listed URL adopts its own tab, not a longer URL that contains it.
 */
function namesExactly(page: { id: string; url: string }, matcher: string): boolean {
	return page.id === matcher || page.url === matcher;
}

function relayEntryMatches(entry: RelayJsonEntry, matcher: string): boolean {
	const needle = matcher.toLowerCase();
	return (
		entry.id === matcher || entry.url.toLowerCase().includes(needle) || entry.title.toLowerCase().includes(needle)
	);
}

function selectRelayEntry(entries: RelayJsonEntry[], options: PickTargetOptions): RelayJsonEntry | null {
	const matcher = options.matcher;
	if (matcher) {
		const exact = entries.filter(e => namesExactly(e, matcher));
		const hits = exact.length > 0 ? exact : entries.filter(e => relayEntryMatches(e, matcher));
		const live = hits.filter(e => e.discarded !== "true");
		if (live.length > 0) return live[0]!;
		if (hits.length > 0) {
			throw new ToolError(
				`The tab matching ${JSON.stringify(options.matcher)} was discarded by Chrome. Click it to reload, then retry.`,
			);
		}
		const summary = entries.map(e => `- ${e.id}  ${e.title || "(untitled)"}  ${e.url}`).join("\n");
		throw new ToolError(
			`No page target matched ${JSON.stringify(options.matcher)} after waiting ${RELAY_MATCH_SETTLE_MS / 1000}s for a newly opened tab. Pass a target id, URL or title substring (browser.targets() lists URLs before adopting), or omit target to open omp's own tab, with url to load the page there. Available pages:\n${summary}`,
		);
	}
	const usable = entries.filter(isAdoptableRelayEntry);
	return usable.find(e => e.active === "true") ?? usable[0] ?? null;
}

/** Select relay pages from /json metadata before probing pages; enumerate targets when metadata offers no selection. */
export async function pickElectronTargetId(browser: Browser, options: PickTargetOptions = {}): Promise<string> {
	throwIfAborted(options.signal);
	let relayHasNoEligibleTabs = false;
	if (options.relayJson) {
		let entries = await fetchRelayEntries(options.relayJson, options.signal);
		const matcher = options.matcher;
		const settleDeadline = Date.now() + RELAY_MATCH_SETTLE_MS;
		while (
			matcher &&
			entries &&
			!entries.some(e => e.type === "page" && relayEntryMatches(e, matcher)) &&
			Date.now() < settleDeadline
		) {
			// If /json has no pages yet, Puppeteer can already know the tab. When neither lists
			// a page, give an explicit target the same short grace as any other just-opened tab.
			if (!entries.some(e => e.type === "page")) {
				if (browser.targets().some(target => String(target.type()) === "page")) break;
				const pages = await abortable(options.signal, () => browser.pages());
				if (pages.length > 0) return await targetIdForPage(await pickPageFromList(pages, options));
			}
			await abortable(options.signal, () => Bun.sleep(Math.min(RELAY_MATCH_POLL_MS, settleDeadline - Date.now())));
			const polled = await fetchRelayEntries(
				options.relayJson,
				options.signal,
				Math.max(1, settleDeadline - Date.now()),
			);
			throwIfAborted(options.signal);
			entries = polled ?? entries;
		}
		if (entries) {
			const pageEntries = entries.filter(e => e.type === "page");
			relayHasNoEligibleTabs = !pageEntries.some(isAdoptableRelayEntry);
			const selected = pageEntries.length > 0 ? selectRelayEntry(pageEntries, options) : null;
			if (selected) {
				const explicitlySelected = !!matcher && isAdoptableRelayEntry(selected);
				const isSelected = (t: Target) => (t as Target & { _targetId?: string })._targetId === selected.id;
				const attachDeadline = Date.now() + PAGE_ATTACH_TIMEOUT_MS;
				let target = browser.targets().find(isSelected);
				if (!target) {
					// Puppeteer learns of a tab from the relay's targetCreated event, which can trail /json.
					try {
						target = await abortable(options.signal, () =>
							browser.waitForTarget(isSelected, { timeout: PAGE_ATTACH_TIMEOUT_MS, signal: options.signal }),
						);
					} catch (error) {
						throwIfAborted(options.signal);
						if (isPuppeteerTimeout(error)) {
							throw new ToolError(
								"Selected tab did not become available before omp could attach; retry, or reopen it if it closed",
							);
						}
						throw error;
					}
				}
				if (explicitlySelected && recoveredRelayTargets.has(target)) return selected.id;
				const canActivate = explicitlySelected && selected.active === "false";
				const remainingAttachMs = attachDeadline - Date.now();
				const page = await attachPageWithTimeout(
					target,
					canActivate ? Math.min(remainingAttachMs, PAGE_ATTACH_TIMEOUT_MS / 2) : remainingAttachMs,
					options.signal,
				);
				const frameTimeoutMs = canActivate ? FRAME_READY_TIMEOUT_MS / 2 : FRAME_READY_TIMEOUT_MS;
				if (page && (await waitForMainFrame(page, frameTimeoutMs, options.signal))) return selected.id;
				if (canActivate) {
					await abortable(options.signal, () =>
						browserConnection(browser).send(
							"OMP.activateLoadedTab",
							{ targetId: selected.id },
							{ timeout: RELAY_JSON_TIMEOUT_MS },
						),
					);
					// This Target can keep its stalled Page promise even after all workers on it have closed.
					recoveredRelayTargets.add(target);
					return selected.id;
				}
				throw new ToolError("Selected tab is not ready; retry after it loads");
			}
		}
	}

	let targets = browser.targets();
	if (!targets.some(target => String(target.type()) === "page")) {
		const pages = await abortable(options.signal, () => browser.pages());
		if (pages.length > 0) return await targetIdForPage(await pickPageFromList(pages, options));
		// An explicit matcher has had its discovery grace; an untargeted open need not wait at all.
		if (relayHasNoEligibleTabs) {
			throw new ToolError(
				"The browser relay is connected but has no eligible tabs to adopt. Open a normal web page in the connected browser (internal pages such as chrome:// or edge://newtab cannot be adopted), then retry.",
			);
		}
		// CDP discovery can start answering before Chromium or Electron has
		// created its first window. Wait for the page, never create a tab in a
		// borrowed browser or mistake endpoint readiness for page readiness.
		try {
			await abortable(options.signal, () =>
				browser.waitForTarget(target => String(target.type()) === "page", {
					timeout: PAGE_ATTACH_TIMEOUT_MS,
					signal: options.signal,
				}),
			);
		} catch (error) {
			throwIfAborted(options.signal);
			if (isPuppeteerTimeout(error)) {
				throw new ToolError("No page targets available on the attached browser");
			}
			throw error;
		}
		targets = browser.targets();
	}
	// A matcher names a tab by an id, URL or title that Chromium reports without attaching. Attach only the tabs it names,
	// so an unrelated tab whose page never resolves can neither delay nor veto them. With no named tab, attach every page.
	const matcher = options.matcher;
	const pages = targets.filter(target => String(target.type()) === "page");
	const exact = matcher
		? pages.filter(target => namesExactly({ id: privateTargetId(target) ?? "", url: target.url() }, matcher))
		: [];
	const named = exact.length > 0 ? exact : matcher ? pages.filter(target => targetNamedBy(target, matcher)) : [];
	const unreadableUrls: string[] = [];
	const discoveredPages = await Promise.all(
		(named.length > 0 ? named : targets).map(async target => {
			if (String(target.type()) !== "page") return null;
			const page = await attachPageWithTimeout(target, PAGE_ATTACH_TIMEOUT_MS, options.signal);
			if (!page || !(await waitForMainFrame(page, FRAME_READY_TIMEOUT_MS, options.signal))) {
				unreadableUrls.push(target.url());
				return null;
			}
			return page;
		}),
	);
	const usablePages = discoveredPages.filter((page): page is Page => page !== null);
	if (unreadableUrls.length > 0 && matcher) {
		throw new ToolError(
			`A browser tab is not ready; retry after it loads to avoid selecting a different tab: ${unreadableUrls.join(", ")}`,
		);
	}
	if (usablePages.length > 0) return await targetIdForPage(await pickPageFromList(usablePages, options));

	const fallbackPages = await abortable(options.signal, () => browser.pages());
	if (!fallbackPages.length) {
		throw new ToolError("No page targets available on the attached browser");
	}
	return await targetIdForPage(await pickPageFromList(fallbackPages, options));
}

/** Whether `matcher` names a page by the id, URL or title Chromium reports for its target, without attaching to the page. */
function targetNamedBy(target: Target, matcher: string): boolean {
	// Puppeteer keeps the CDP target info private; without it, a title match needs the attached page.
	const info = (target as Target & { _getTargetInfo?(): { title?: string } })._getTargetInfo?.();
	const entry = { id: privateTargetId(target) ?? "", type: "page", title: info?.title ?? "", url: target.url() };
	return relayEntryMatches(entry, matcher);
}

async function enrichPages(
	pages: Page[],
	signal?: AbortSignal,
): Promise<Array<{ page: Page; id: string; url: string; title: string }>> {
	return await Promise.all(
		pages.map(async page => {
			await waitForMainFrame(page, FRAME_READY_TIMEOUT_MS, signal);
			const id = (page.target() as Target & { _targetId?: string })._targetId ?? "";
			let url = "";
			try {
				url = page.url();
			} catch {
				url = "";
			}
			const title = ((await abortable(signal, () => page.title().catch(() => ""))) ?? "").trim();
			return { page, id, url, title };
		}),
	);
}

async function pickPageFromList(pages: Page[], options: PickTargetOptions): Promise<Page> {
	const enriched = await enrichPages(pages, options.signal);
	const matcher = options.matcher;
	if (matcher) {
		const exact = enriched.find(p => namesExactly(p, matcher));
		if (exact) return exact.page;
		const needle = matcher.toLowerCase();
		const hit = enriched.find(p => p.url.toLowerCase().includes(needle) || p.title.toLowerCase().includes(needle));
		if (hit) return hit.page;
		const summary = enriched.map(p => `- ${p.id}  ${p.title || "(untitled)"}  ${p.url}`).join("\n");
		throw new ToolError(`No page target matched ${JSON.stringify(matcher)}. Available pages:\n${summary}`);
	}
	const usable = enriched.filter(
		p => !ATTACH_TARGET_SKIP_PATTERN.test(p.url) && !ATTACH_TARGET_SKIP_PATTERN.test(p.title),
	);
	return usable[0]?.page ?? enriched[0]!.page;
}

/**
 * SIGTERM the process tree, wait briefly, then SIGKILL anything still alive.
 * Single-process variant for our own spawned children.
 */
export async function gracefulKillTreeOnce(pid: number, gracePeriodMs = 2000): Promise<void> {
	const process = Process.fromPid(pid);
	if (!process) return;
	await process.terminate({ gracefulMs: gracePeriodMs, timeoutMs: 500 });
}

/** SIGKILL the process tree at once, for our own child whose graceful shutdown has nothing worth keeping. */
export async function killTreeOnce(pid: number): Promise<void> {
	const process = Process.fromPid(pid);
	if (!process) return;
	await process.terminate({ gracefulMs: -1, timeoutMs: 500 });
}
