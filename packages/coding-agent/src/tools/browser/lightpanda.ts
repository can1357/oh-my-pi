import { $which, logger } from "@oh-my-pi/pi-utils";
import type { Subprocess } from "bun";
import type { Browser } from "puppeteer-core";
import { ToolAbortError, ToolError, throwIfAborted } from "../tool-errors";
import { findFreeCdpPort, gracefulKillTreeOnce, waitForCdp } from "./attach";
import { BROWSER_PROTOCOL_TIMEOUT_MS, connectPuppeteer, DEFAULT_VIEWPORT, loadPuppeteer } from "./launch";
import { lightpandaEnvironment } from "./lightpanda-env";

export interface LightpandaKind {
	kind: "lightpanda";
	path: string;
}

export class LightpandaUnavailableError extends ToolError {
	constructor(message: string) {
		super(message);
		this.name = "LightpandaUnavailableError";
	}
}

interface LightpandaLaunchOptions {
	cwd: string;
	viewport?: { width: number; height: number; deviceScaleFactor?: number };
	signal?: AbortSignal;
}

interface LightpandaLaunchResult {
	browser: Browser;
	wsEndpoint: string;
	cdpUrl: string;
	pid: number;
	subprocess: Subprocess;
}

/** Resolve an installed executable, unless only automatic selection is disabled. */
export function resolveLightpandaKind(
	env: Record<string, string | undefined> = process.env,
	explicit = false,
): LightpandaKind | null {
	if (!explicit && env.PI_BROWSER_LIGHTPANDA === "0") return null;
	const executable = $which("lightpanda", { PATH: env.PATH ?? "", requireAbsolutePaths: true });
	return executable ? { kind: "lightpanda", path: executable } : null;
}

/** Start OMP-owned Lightpanda on a loopback CDP port and connect Puppeteer. */
export async function launchLightpanda(
	kind: LightpandaKind,
	options: LightpandaLaunchOptions,
): Promise<LightpandaLaunchResult> {
	if (options.signal?.aborted) throw new ToolAbortError("Browser open aborted");
	const puppeteer = await loadPuppeteer();
	const port = await findFreeCdpPort();
	throwIfAborted(options.signal);
	const cdpUrl = `http://127.0.0.1:${port}`;

	let subprocess: Subprocess | undefined;
	const abortController = new AbortController();
	let unlink: (() => void) | undefined;
	if (options.signal) {
		const onParentAbort = () => abortController.abort();
		options.signal.addEventListener("abort", onParentAbort, { once: true });
		unlink = () => options.signal?.removeEventListener("abort", onParentAbort);
	}
	try {
		try {
			subprocess = Bun.spawn(
				[
					kind.path,
					"serve",
					"--host",
					"127.0.0.1",
					"--port",
					String(port),
					"--log-level",
					"warn",
					"--log-format",
					"logfmt",
					"--disable-metrics",
				],
				{
					cwd: options.cwd,
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					env: lightpandaEnvironment(),
				},
			);
		} catch {
			throw new LightpandaUnavailableError("Lightpanda could not be launched.");
		}
		subprocess.unref();

		// Early subprocess exit aborts CDP polling instead of leaving a 30s timer.
		const exited = subprocess.exited.then(code => {
			abortController.abort();
			throw new LightpandaUnavailableError(`Lightpanda exited before CDP became ready (exit ${code}).`);
		});
		await Promise.race([waitForCdp(cdpUrl, 30_000, abortController.signal), exited]);
		throwIfAborted(options.signal);

		const browser = await connectPuppeteer(puppeteer, {
			browserURL: cdpUrl,
			defaultViewport: options.viewport ?? DEFAULT_VIEWPORT,
			protocolTimeout: BROWSER_PROTOCOL_TIMEOUT_MS,
		});
		if (options.signal?.aborted) {
			// Disconnect the CDP link, then stop the process; no daemonLease for Lightpanda.
			await browser.disconnect().catch(() => undefined);
			throw new ToolAbortError("Browser open aborted");
		}
		return { browser, wsEndpoint: browser.wsEndpoint(), cdpUrl, pid: subprocess.pid, subprocess: subprocess! };
	} catch (error) {
		if (subprocess) {
			await stopLightpanda(subprocess).catch(stopError => {
				logger.warn("Failed to stop Lightpanda after startup failure", {
					error: stopError instanceof Error ? stopError.message : String(stopError),
				});
			});
		}
		if (options.signal?.aborted) throw new ToolAbortError("Browser open aborted");
		if (error instanceof LightpandaUnavailableError) throw error;
		if (error instanceof ToolAbortError || (error instanceof Error && error.name === "AbortError")) {
			// The local controller aborts only when the subprocess exits early; a parent abort
			// was handled above.
			throw new LightpandaUnavailableError("Lightpanda exited before CDP became ready.");
		}
		throw new LightpandaUnavailableError("Lightpanda's local CDP endpoint did not become ready.");
	} finally {
		unlink?.();
	}
}

/** Stop the Lightpanda process tree owned by one browser handle. */
export async function stopLightpanda(subprocess: Subprocess | undefined): Promise<void> {
	if (!subprocess) return;
	if (subprocess.exitCode !== null || (subprocess.signalCode ?? null) !== null) return;
	await gracefulKillTreeOnce(subprocess.pid);
}
