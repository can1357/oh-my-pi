/**
 * Exposure backends for the blob broker: make the loopback blob server
 * reachable by provider-side image fetchers.
 *
 * Every adapter resolves to a public base URL. Tunnel adapters own a child
 * process whose exit is observable via {@link ActiveExposure.exited} so the
 * broker can stop advertising URLs the moment the tunnel dies.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $which, logger } from "@oh-my-pi/pi-utils";
import {
	credentialString,
	type DestinationProcessContext,
	type DestinationRuntimeConfig,
	destinationSpawnContext,
	optionString,
} from "./uploader-runtime";

import type { ExposureKind } from "./destinations";

export interface ExposureConfig {
	kind: ExposureKind;
	/**
	 * Externally reachable base URL. Required for `ssh` (the remote web server
	 * fronting the forwarded port); optional for `direct`, which otherwise
	 * advertises the bind address itself (LAN / same-host use).
	 */
	publicBaseUrl?: string;
	/** Blob server bind host. Loopback for tunnels; `0.0.0.0` for direct serving. */
	bindHost: string;
	/** `user@host[:port]` destination for the ssh reverse forward. */
	sshTarget?: string;
	/** Remote listen port of the ssh reverse forward. */
	sshRemotePort?: number;
	/** Destination-specific non-secret tunnel settings. */
	options: DestinationRuntimeConfig["options"];
	/** Destination credentials. Values must never be included in logs or errors. */
	credentials: DestinationRuntimeConfig["credentials"];
	/** Environment and cwd for tunnel children; defaults to this process. */
	spawn?: DestinationProcessContext;
}

/** Live exposure of one local port. */
export interface ActiveExposure {
	readonly kind: ExposureKind;
	/** Public base URL (no trailing slash) that reaches the local blob server. */
	readonly baseUrl: string;
	/** Resolves when the tunnel child exits; `null` for processless kinds. */
	readonly exited: Promise<void> | null;
	/** Pid of the current tunnel child; undefined for processless kinds. */
	pid(): number | undefined;
	stop(): void;
}

/** Path served by blob origins for the edge-to-origin health check. */
export const BLOB_HEALTH_PATH = "/.well-known/omp-blob-health";

const READY_TIMEOUT_MS = 30_000;
const DEFAULT_HEALTH_ATTEMPTS = 5;
const MAX_HEALTH_ATTEMPTS = 10;
const DEFAULT_HEALTH_BACKOFF_MS = 250;
const MAX_HEALTH_BACKOFF_MS = 5_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 3_000;
const MAX_HEALTH_TIMEOUT_MS = 30_000;

/** Retry and timeout limits for an exposure edge-to-origin health probe. */
export interface ExposureHealthProbeOptions {
	/** Maximum fetch attempts before the exposure is rejected. */
	attempts?: number;
	/** Delay between attempts, in milliseconds. */
	backoffMs?: number;
	/** Per-attempt fetch timeout, in milliseconds. */
	timeoutMs?: number;
}

/** ssh prints nothing on success; alive past this grace period means forwarded. */
const SSH_READY_GRACE_MS = 1_500;

/** First `https://<sub>.trycloudflare.com` origin in a cloudflared log line. */
export function parseCloudflaredUrl(line: string): string | null {
	return /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(line)?.[0] ?? null;
}

/** Public URL from an ngrok `--log-format json` line (`started tunnel`). */
export function parseNgrokUrl(line: string): string | null {
	if (!line.includes('"url"')) return null;
	try {
		const parsed = JSON.parse(line) as { msg?: string; url?: string };
		if (typeof parsed.url === "string" && parsed.url.startsWith("https://")) return parsed.url;
	} catch {
		// Interleaved non-JSON output; keep scanning.
	}
	return null;
}

/** Funnel URL from `tailscale funnel` foreground output. */
export function parseTailscaleUrl(line: string): string | null {
	const match = /https:\/\/[a-z0-9.-]+\.ts\.net[^\s|]*/.exec(line);
	return match ? match[0].replace(/\/+$/, "") : null;
}

const LOCALHOST_RUN_HOST = String.raw`(?:[a-z0-9-]+\.)+(?:lhr\.life|lhr\.rocks|localhost\.run)`;
const LOCALHOST_RUN_HOST_PATTERN = new RegExp(`^${LOCALHOST_RUN_HOST}$`, "i");
const LOCALHOST_RUN_URL_PATTERN = new RegExp(String.raw`https://(${LOCALHOST_RUN_HOST})(?![a-z0-9-]|\.[a-z0-9])`, "gi");

/** Tunnel host on a localhost.run domain; excludes the service's own admin console. */
function isLocalhostRunTunnelHost(host: string): boolean {
	return LOCALHOST_RUN_HOST_PATTERN.test(host) && host.toLowerCase() !== "admin.localhost.run";
}

/** Registered localhost.run TLS origin from its JSON or text output. */
export function parseLocalhostRunUrl(line: string): string | null {
	const trimmed = line.trim();
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as { type?: unknown; domain?: unknown; data?: { address?: unknown } };
			// Current CloudEvents shape: `run.localhost.tunnel.registered` with `data.address`;
			// legacy shape: `registered` with a top-level `domain`.
			const host =
				typeof parsed.type === "string" && parsed.type.endsWith(".tunnel.registered")
					? parsed.data?.address
					: parsed.type === "registered"
						? parsed.domain
						: undefined;
			return typeof host === "string" && isLocalhostRunTunnelHost(host) ? `https://${host.toLowerCase()}` : null;
		} catch {
			// localhost.run may interleave its JSON events with SSH diagnostics.
		}
	}
	for (const match of line.matchAll(LOCALHOST_RUN_URL_PATTERN)) {
		if (isLocalhostRunTunnelHost(match[1])) return `https://${match[1].toLowerCase()}`;
	}
	return null;
}

/** Public HTTPS origin printed by Pinggy's SSH endpoint. */
export function parsePinggyUrl(line: string): string | null {
	return (
		/https:\/\/[a-z0-9-]+\.(?:a\.pinggy\.link|free\.pinggy\.link|pinggy\.link|pinggy\.online)/i.exec(line)?.[0] ??
		null
	);
}

/** Public HTTPS origin printed by `devtunnel host`. */
export function parseDevtunnelUrl(line: string): string | null {
	return /https:\/\/[a-z0-9-]+-\d+\.[a-z0-9.-]+\.devtunnels\.ms/i.exec(line)?.[0] ?? null;
}

/** Public frontend origin printed by `zrok share public`. */
export function parseZrokUrl(line: string): string | null {
	return /https:\/\/[a-z0-9-]+\.share\.zrok\.io/i.exec(line)?.[0] ?? null;
}

/** HTTP origin constructed from the host and port reported by `bore local`. */
export function parseBoreUrl(line: string, fallbackHost?: string): string | null {
	const match = /listening at (?:(?<host>[a-z0-9.-]+):)?(?<port>\d+)/i.exec(line);
	const host = match?.groups?.host ?? fallbackHost;
	const port = match?.groups?.port;
	return host && port ? `http://${host}:${port}` : null;
}

function requireBinary(spawn: DestinationProcessContext, name: string): string {
	const path = $which(name, { PATH: spawn.env.PATH ?? spawn.env.Path ?? "" });
	if (!path) {
		throw new Error(`imageUrls exposure "${name}" requires the ${name} binary on PATH`);
	}
	return path;
}

function normalizeBaseUrl(url: string): string {
	return url.replace(/\/+$/, "");
}

function boundedInteger(value: number | undefined, fallback: number, maximum: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(maximum, Math.max(0, Math.floor(value)));
}

/**
 * Verify that a public exposure reaches the local blob origin.
 *
 * Each request is cache-busted and time-bounded. Only the broker health
 * endpoint's exact 204 response is accepted; errors expose only the sanitized
 * destination origin and final status.
 */
export async function probeExposureHealth(
	baseUrl: string,
	fetchFn: typeof globalThis.fetch = globalThis.fetch,
	options: ExposureHealthProbeOptions = {},
): Promise<void> {
	const attempts = Math.max(1, boundedInteger(options.attempts, DEFAULT_HEALTH_ATTEMPTS, MAX_HEALTH_ATTEMPTS));
	const backoffMs = boundedInteger(options.backoffMs, DEFAULT_HEALTH_BACKOFF_MS, MAX_HEALTH_BACKOFF_MS);
	const timeoutMs = Math.max(1, boundedInteger(options.timeoutMs, DEFAULT_HEALTH_TIMEOUT_MS, MAX_HEALTH_TIMEOUT_MS));
	const healthUrl = new URL(BLOB_HEALTH_PATH, `${normalizeBaseUrl(baseUrl)}/`);
	const destination = healthUrl.origin;
	let finalStatus = "request failed";

	for (let attempt = 0; attempt < attempts; attempt++) {
		healthUrl.searchParams.set("nonce", `${Date.now().toString(36)}-${attempt.toString(36)}`);
		try {
			// `cache` is absent from older undici RequestInit types; the
			// intersection keeps this compiling against both old and new sets.
			const init: RequestInit & { cache?: "no-store" } = {
				cache: "no-store",
				signal: AbortSignal.timeout(timeoutMs),
			};
			const response = await fetchFn(healthUrl, init);
			if (response.status === 204) return;
			finalStatus = `HTTP ${response.status}`;
			try {
				await response.body?.cancel();
			} catch {
				// The response status is authoritative even if body disposal fails.
			}
		} catch (error) {
			finalStatus = error instanceof DOMException && error.name === "TimeoutError" ? "timeout" : "request failed";
		}
		if (attempt + 1 < attempts && backoffMs > 0) await Bun.sleep(backoffMs);
	}

	throw new Error(`Exposure health probe for ${destination} failed with status ${finalStatus}`);
}

/** Start an exposure and verify its public origin; release the listener if verification fails. */
export async function startHealthyExposure(
	config: ExposureConfig,
	port: number,
	fetchFn: typeof globalThis.fetch,
): Promise<ActiveExposure> {
	const exposure = await startExposure(config, port);
	try {
		await probeExposureHealth(exposure.baseUrl, fetchFn);
		return exposure;
	} catch (error) {
		exposure.stop();
		await exposure.exited;
		throw error;
	}
}

/**
 * SIGTERM, escalating to SIGKILL after a grace period. `tailscale funnel`
 * observably survives a bare SIGTERM mid-startup, and a leaked funnel child
 * blocks every later funnel invocation on the machine.
 */
function killTunnelProcess(proc: Bun.Subprocess): void {
	proc.kill();
	const timer = setTimeout(() => {
		if (proc.exitCode === null) proc.kill("SIGKILL");
	}, 2_000);
	timer.unref();
}

/**
 * Spawn a tunnel process with its output redirected to a temp log file and
 * poll the file until `extract` yields the public URL. Kills the child and
 * throws on exit or timeout.
 *
 * Deliberately avoids piped stdio: a piped subprocess with an active reader
 * spuriously settles `proc.exited` after `unref()` (observed on Bun 1.3.14,
 * exit code 143 with the process still alive), and an unconsumed pipe would
 * eventually block — or SIGPIPE-kill — the Go tunnel binaries. A file sink
 * has neither failure mode, so `exited` remains a trustworthy death signal.
 */
async function spawnUrlTunnel(
	spawn: DestinationProcessContext,
	argv: string[],
	extract: (line: string) => string | null,
	readyPattern?: RegExp,
): Promise<{ proc: Bun.Subprocess; baseUrl: string }> {
	const logPath = path.join(os.tmpdir(), `omp-blob-tunnel-${Date.now().toString(36)}-${process.pid}.log`);
	const fd = fs.openSync(logPath, "w");
	let proc: Bun.Subprocess;
	try {
		proc = Bun.spawn(argv, {
			env: { ...spawn.env },
			stdin: "ignore",
			stdout: fd,
			stderr: fd,
			cwd: spawn.cwd,
			windowsHide: true,
		});
	} finally {
		fs.closeSync(fd);
	}

	const deadline = Date.now() + READY_TIMEOUT_MS;
	let scanned = 0;
	let baseUrl: string | undefined;
	while (Date.now() < deadline) {
		// Capture exit before reading: a process observed dead here cannot write
		// after the read below, so that read sees its final output. Checking exit
		// after the read races a fast tunnel that prints its URL and then exits.
		const exitCode = proc.exitCode;
		let text = "";
		try {
			text = await Bun.file(logPath).text();
		} catch {
			// Log file not flushed yet; keep polling.
		}
		if (text.length > scanned) {
			if (baseUrl === undefined) {
				for (const line of text.slice(scanned).split("\n")) {
					const url = extract(line);
					if (url) {
						baseUrl = normalizeBaseUrl(url);
						break;
					}
				}
				scanned = text.lastIndexOf("\n") + 1;
			}
			// The URL banner can precede edge registration (cloudflared prints the
			// hostname before any connection is live); wait for the ready marker.
			if (baseUrl !== undefined && (!readyPattern || readyPattern.test(text))) {
				return { proc, baseUrl };
			}
		}
		if (exitCode !== null) {
			throw new Error(`${argv[0]} exited with code ${exitCode} before reporting a tunnel URL`);
		}
		await Bun.sleep(150);
	}
	killTunnelProcess(proc);
	throw new Error(`${argv[0]} did not report a tunnel URL within ${READY_TIMEOUT_MS / 1000}s`);
}

function processExposure(kind: ExposureKind, baseUrl: string, proc: Bun.Subprocess): ActiveExposure {
	proc.unref();
	return {
		kind,
		baseUrl,
		exited: proc.exited.then(() => undefined),
		pid: () => proc.pid,
		stop: () => killTunnelProcess(proc),
	};
}

/**
 * Keep an authenticated Pinggy tunnel behind its configured stable hostname.
 * Random-hostname modes deliberately return their child exit to the broker:
 * restarting those would silently invalidate every already-published URL.
 */
function restartingPinggyExposure(
	spawn: DestinationProcessContext,
	baseUrl: string,
	argv: string[],
	initialProc: Bun.Subprocess,
): ActiveExposure {
	let proc = initialProc;
	let stopping = false;
	proc.unref();
	const exited = (async () => {
		while (true) {
			await proc.exited;
			if (stopping) return;
			try {
				const restarted = await spawnUrlTunnel(spawn, argv, parsePinggyUrl);
				if (stopping) {
					killTunnelProcess(restarted.proc);
					await restarted.proc.exited;
					return;
				}
				proc = restarted.proc;
				proc.unref();
			} catch {
				logger.warn("blob-broker: authenticated Pinggy tunnel failed to reconnect");
				return;
			}
		}
	})();
	return {
		kind: "pinggy",
		baseUrl,
		exited,
		pid: () => proc.pid,
		stop: () => {
			stopping = true;
			killTunnelProcess(proc);
		},
	};
}

/**
 * Expose `port` per `config`. Throws when the backend is missing,
 * misconfigured, or fails to come up; the caller degrades to inline base64.
 */
export async function startExposure(config: ExposureConfig, port: number): Promise<ActiveExposure> {
	const spawn = destinationSpawnContext(config.spawn);
	switch (config.kind) {
		case "direct": {
			const baseUrl = normalizeBaseUrl(config.publicBaseUrl ?? `http://${config.bindHost}:${port}`);
			return { kind: "direct", baseUrl, exited: null, pid: () => undefined, stop: () => {} };
		}
		case "cloudflared": {
			const binary = requireBinary(spawn, "cloudflared");
			const { proc, baseUrl } = await spawnUrlTunnel(
				spawn,
				[binary, "tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`],
				parseCloudflaredUrl,
				/Registered tunnel connection/,
			);
			return processExposure("cloudflared", baseUrl, proc);
		}
		case "ngrok": {
			const binary = requireBinary(spawn, "ngrok");
			const { proc, baseUrl } = await spawnUrlTunnel(
				spawn,
				[binary, "http", String(port), "--log", "stdout", "--log-format", "json"],
				parseNgrokUrl,
			);
			return processExposure("ngrok", baseUrl, proc);
		}
		case "tailscale": {
			const binary = requireBinary(spawn, "tailscale");
			const { proc, baseUrl } = await spawnUrlTunnel(spawn, [binary, "funnel", String(port)], parseTailscaleUrl);
			return processExposure("tailscale", baseUrl, proc);
		}
		case "localhost-run": {
			const binary = requireBinary(spawn, "ssh");
			const { proc, baseUrl } = await spawnUrlTunnel(
				spawn,
				[
					binary,
					"-o",
					"BatchMode=yes",
					"-o",
					"StrictHostKeyChecking=accept-new",
					"-o",
					"ServerAliveInterval=30",
					"-o",
					"ServerAliveCountMax=3",
					"-o",
					"ExitOnForwardFailure=yes",
					"-R",
					`80:127.0.0.1:${port}`,
					"nokey@localhost.run",
					"--",
					"--output",
					"json",
				],
				parseLocalhostRunUrl,
			);
			return processExposure("localhost-run", baseUrl, proc);
		}
		case "pinggy": {
			const binary = requireBinary(spawn, "ssh");
			const token = credentialString(config, "token");
			const argv = token
				? [
						binary,
						"-p",
						"443",
						"-o",
						"BatchMode=yes",
						"-o",
						"StrictHostKeyChecking=accept-new",
						"-R",
						`0:127.0.0.1:${port}`,
						`${token}@pro.pinggy.io`,
					]
				: [
						binary,
						"-p",
						"443",
						"-o",
						"BatchMode=yes",
						"-o",
						"StrictHostKeyChecking=accept-new",
						"-o",
						"ServerAliveInterval=30",
						"-o",
						"ServerAliveCountMax=3",
						"-o",
						"ExitOnForwardFailure=yes",
						"-R",
						`0:127.0.0.1:${port}`,
						"free.pinggy.io",
					];
			const { proc, baseUrl } = await spawnUrlTunnel(spawn, argv, parsePinggyUrl);
			if (token && config.publicBaseUrl) {
				return restartingPinggyExposure(spawn, normalizeBaseUrl(config.publicBaseUrl), argv, proc);
			}
			return processExposure("pinggy", baseUrl, proc);
		}
		case "devtunnel": {
			const binary = requireBinary(spawn, "devtunnel");
			const { proc, baseUrl } = await spawnUrlTunnel(
				spawn,
				[binary, "host", "-p", String(port), "--allow-anonymous", "--protocol", "http"],
				parseDevtunnelUrl,
			);
			return processExposure("devtunnel", baseUrl, proc);
		}
		case "zrok": {
			const binary = requireBinary(spawn, "zrok");
			const { proc, baseUrl } = await spawnUrlTunnel(
				spawn,
				[binary, "share", "public", `http://127.0.0.1:${port}`, "--headless", "--backend-mode", "proxy"],
				parseZrokUrl,
			);
			return processExposure("zrok", baseUrl, proc);
		}
		case "bore": {
			const server = optionString(config, "server", "bore.pub");
			if (!server) throw new Error('imageUrls exposure "bore" requires options.server');
			const secret = credentialString(config, "secret");
			const binary = requireBinary(spawn, "bore");
			const argv = [binary, "local", String(port), "--to", server];
			if (secret) argv.push("--secret", secret);
			const { proc, baseUrl } = await spawnUrlTunnel(spawn, argv, line => parseBoreUrl(line, server));
			return processExposure("bore", baseUrl, proc);
		}
		case "named-cloudflared": {
			if (!config.publicBaseUrl) {
				throw new Error('imageUrls exposure "named-cloudflared" requires imageUrls.publicBaseUrl');
			}
			const token = credentialString(config, "tunnelToken");
			let args: string[];
			if (token) {
				args = ["tunnel", "--no-autoupdate", "run", "--token", token];
			} else {
				const configFile = optionString(config, "configFile");
				const tunnelName = optionString(config, "tunnelName");
				if (!configFile || !tunnelName) {
					throw new Error(
						'imageUrls exposure "named-cloudflared" requires credentials.tunnelToken or options.configFile and options.tunnelName',
					);
				}
				args = ["tunnel", "--no-autoupdate", "--config", configFile, "run", tunnelName];
			}
			const argv = [requireBinary(spawn, "cloudflared"), ...args];
			const baseUrl = normalizeBaseUrl(config.publicBaseUrl);
			const { proc } = await spawnUrlTunnel(
				spawn,
				argv,
				() => baseUrl,
				/Registered tunnel connection|Connection [a-z0-9-]+ registered/i,
			);
			return processExposure("named-cloudflared", baseUrl, proc);
		}
		case "ssh": {
			if (!config.publicBaseUrl) throw new Error('imageUrls exposure "ssh" requires imageUrls.publicBaseUrl');
			if (!config.sshTarget) throw new Error('imageUrls exposure "ssh" requires imageUrls.sshTarget');
			const binary = requireBinary(spawn, "ssh");
			const remotePort = config.sshRemotePort ?? 8787;
			const proc = Bun.spawn(
				[
					binary,
					"-o",
					"BatchMode=yes",
					"-o",
					"ExitOnForwardFailure=yes",
					"-N",
					"-R",
					`${remotePort}:127.0.0.1:${port}`,
					config.sshTarget,
				],
				{
					env: { ...spawn.env },
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					cwd: spawn.env.HOME ?? os.homedir(),
					windowsHide: true,
				},
			);
			const early = await Promise.race([
				proc.exited.then(code => code),
				Bun.sleep(SSH_READY_GRACE_MS).then(() => null),
			]);
			if (early !== null) {
				throw new Error(`ssh reverse forward to ${config.sshTarget} exited with code ${early}`);
			}
			logger.debug("blob-broker: ssh reverse forward established", {
				target: config.sshTarget,
				remotePort,
				localPort: port,
			});
			return processExposure("ssh", normalizeBaseUrl(config.publicBaseUrl), proc);
		}
	}
}
