import {
	type ClipboardImage,
	copyToClipboard as nativeCopyToClipboard,
	readImageFromClipboard as nativeReadImageFromClipboard,
	readMacFileUrlsFromClipboard as nativeReadMacFileUrlsFromClipboard,
	readTextFromClipboard as nativeReadTextFromClipboard,
} from "@oh-my-pi/pi-natives/clipboard";
import { OMP_RICHTEXT_MIME } from "../atoms/clipboard";
import { isSsh } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { activeTerminalDriver, writeTerminalSequence } from "@oh-my-pi/pi-tui/driver/session";
import { isWsl } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { SUPPORTED_IMAGE_MIME_TYPES } from "@oh-my-pi/pi-utils/mime";

type SpawnCaptureOptions = { input?: string; timeoutMs?: number };

/**
 * Run a subprocess and capture its stdout without blocking the event loop.
 *
 * Termux and Linux fallback tools can block waiting on a selection owner.
 * Keep their timeouts off the render loop (#4235).
 *
 * @throws Error when the child fails to spawn, is killed by the timeout, or
 *   exits with a non-zero status. Callers rely on this to use platform
 *   fallbacks or report an empty clipboard.
 */
async function spawnCapture(cmd: string[], options: SpawnCaptureOptions & { encoding: "bytes" }): Promise<Uint8Array>;
async function spawnCapture(cmd: string[], options?: SpawnCaptureOptions): Promise<string>;
async function spawnCapture(
	cmd: string[],
	options: SpawnCaptureOptions & { encoding?: "bytes" } = {},
): Promise<string | Uint8Array> {
	const timeoutMs = options.timeoutMs ?? 2000;
	const proc = Bun.spawn(cmd, {
		stdout: "pipe",
		stderr: "pipe",
		stdin: options.input !== undefined ? Buffer.from(options.input) : "ignore",
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill();
	}, timeoutMs);
	try {
		const stderr = new Response(proc.stderr).text().catch(() => "");
		const response = new Response(proc.stdout);
		const stdout =
			options.encoding === "bytes" ? new Uint8Array(await response.arrayBuffer()) : await response.text();
		await proc.exited;
		if (timedOut) {
			throw new Error(`${cmd[0]} timed out after ${timeoutMs}ms`);
		}
		if (proc.exitCode !== 0) {
			const detail = (await stderr).trim();
			throw new Error(`${cmd[0]} exited with code ${proc.exitCode}${detail ? `: ${detail}` : ""}`);
		}
		return stdout;
	} finally {
		clearTimeout(timer);
	}
}

function hasDisplay(): boolean {
	return process.platform !== "linux" || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

/**
 * True when the clipboard this process reads is the one the user's terminal copies into.
 * Over SSH every backend reads a clipboard of the remote host (the Mac pasteboard, the Windows host
 * behind WSL, Termux, a host-side X11/Wayland desktop). Even an X11-forwarded `DISPLAY` cannot be
 * trusted: a tmux session on the host keeps a stale `localhost:10.0` whose port a later SSH
 * session (possibly another user's) can own, so SSH never reads the system clipboard.
 */
export function isClipboardTerminalLocal(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isSsh(env);
}

/** Return Finder's selected paths, never a path inferred from a plain-text URL. */
export async function readMacFileUrlsFromClipboard(): Promise<string[]> {
	if (process.platform !== "darwin") return [];
	try {
		return await nativeReadMacFileUrlsFromClipboard();
	} catch (error) {
		logger.warn("clipboard: failed to read macOS file URLs", { error: String(error) });
		return [];
	}
}

/**
 * Copy text to the system clipboard.
 *
 * Emits OSC 52 first when running in a real terminal (works over SSH/mosh),
 * then attempts native clipboard copy as best-effort for local sessions.
 * On Termux, tries `termux-clipboard-set` before native.
 *
 * With `html`, the terminal also gets an OSC 5522 write offering the text and
 * that HTML (kitty's clipboard protocol: Tern and kitty take it, other
 * terminals ignore it), after the native copy: that one holds the text alone
 * and would replace the HTML had it landed last.
 *
 * The terminal writes go through `writeTerminalSequence`, so they cannot tear
 * a TUI frame; from a worker thread they are skipped and only the native copy
 * runs.
 *
 * @param text - UTF-8 text to place on the clipboard.
 * @param options - Fullscreen selection can target the client terminal alone (SSH),
 * and request its active driver’s multiplexer envelope. Other callers keep their ordinary route.
 * `html` and `richText` carry the document's styled and structured flavors.
 */
export async function copyToClipboard(
	text: string,
	options?: { terminalOnly?: boolean; passthrough?: boolean; html?: string; richText?: string },
): Promise<void> {
	const rich = options?.html !== undefined || options?.richText !== undefined;
	if (!rich) copyThroughTerminal(text, options);
	// A selection made over SSH belongs to the client, never to a desktop on the server.
	if (!options?.terminalOnly) await copyNatively(text);
	if (rich) copyThroughTerminal(text, options);
}

/** Raw bytes per OSC 5522 data packet: 4096 base64 characters each. */
const OSC5522_CHUNK = 3072;

/**
 * Copy through the terminal: OSC 52 with `text`, then with `html` an OSC 5522
 * write of the text and that HTML: a `write` packet, each type's data in
 * `wdata` packets (the type base64 in their metadata), and the empty `wdata`
 * that ends it.
 */
function copyThroughTerminal(
	text: string,
	options?: { passthrough?: boolean; html?: string; richText?: string },
): void {
	if (!process.stdout.isTTY) return;
	let osc = `\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`;
	if (options?.html !== undefined || options?.richText !== undefined) {
		osc += "\x1b]5522;type=write\x07";
		for (const [mime, data] of [
			["text/plain", text],
			["text/html", options?.html],
			[OMP_RICHTEXT_MIME, options?.richText],
		] as const) {
			if (data === undefined) continue;
			const head = `\x1b]5522;type=wdata:mime=${Buffer.from(mime).toString("base64")};`;
			const bytes = Buffer.from(data);
			for (let at = 0; at < bytes.length; at += OSC5522_CHUNK) {
				osc += `${head}${bytes.subarray(at, at + OSC5522_CHUNK).toString("base64")}\x07`;
			}
		}
		osc += "\x1b]5522;type=wdata\x07";
	}
	const driver = options?.passthrough ? activeTerminalDriver() : null;
	const wrapped = driver?.passthrough(osc) ?? osc;
	// tmux may accept OSC 52 into its paste buffer even when passthrough is disabled.
	writeTerminalSequence(wrapped !== osc && driver?.capabilities.multiplexer === "tmux" ? osc + wrapped : wrapped);
}

/** The native half of {@link copyToClipboard}: best effort, for local sessions. */
async function copyNatively(text: string): Promise<void> {
	if (process.env.TERMUX_VERSION) {
		try {
			await spawnCapture(["termux-clipboard-set"], { input: text, timeoutMs: 5000 });
			return;
		} catch {
			// A desktop session may still have a native clipboard.
		}
	}
	try {
		if (process.env.TERMUX_VERSION) {
			// Android has no in-process native clipboard API; keep one bounded
			// Termux clipboard path rather than retrying via nativeCopyToClipboard.
			await spawnCapture(["termux-clipboard-set"], { input: text, timeoutMs: 5000 });
			return;
		}
		await nativeCopyToClipboard(text);
	} catch {
		// Copy is best effort; the terminal also gets OSC 52.
	}
}

// PowerShell one-liner that emits the Windows clipboard image as base64-encoded
// PNG on stdout, or nothing when the clipboard does not hold image data. Used
// for WSL interop and Windows clipboard formats the native reader cannot decode.
const POWERSHELL_IMAGE_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$img = [System.Windows.Forms.Clipboard]::GetImage()
if ($img -ne $null) {
	$ms = New-Object System.IO.MemoryStream
	$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
	[Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))
}
`;

const POWERSHELL_TIMEOUT_MS = 8000;

/**
 * Read an image through the Windows host's PowerShell.
 *
 * Native Windows calls this only after a failed read. WSL uses it first:
 * a Wayland socket does not guarantee access to the Windows host's selection.
 *
 * Returns null when no image is on the clipboard, the host PowerShell is
 * missing, or the bridge times out.
 */
async function readImageViaPowerShell(): Promise<ClipboardImage | null> {
	const stdout = await runPowerShell(
		["-NoProfile", "-NonInteractive", "-Sta", "-Command", POWERSHELL_IMAGE_SCRIPT],
		"clipboard: powershell read failed",
	);
	const b64 = stdout?.trim();
	if (!b64) return null;
	const bytes = Buffer.from(b64, "base64");
	if (bytes.byteLength === 0) return null;
	return { data: bytes, mimeType: "image/png" };
}

/**
 * Runs `powershell.exe` with `args`, killing it after {@link POWERSHELL_TIMEOUT_MS}. Resolves its stdout on
 * exit 0, or null when the host is missing, the bridge fails or times out, or the script exits non-zero.
 */
async function runPowerShell(args: readonly string[], failureMessage: string): Promise<string | null> {
	try {
		const proc = Bun.spawn(["powershell.exe", ...args], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
		const timer = setTimeout(() => proc.kill(), POWERSHELL_TIMEOUT_MS);
		let stdout = "";
		try {
			stdout = await new Response(proc.stdout).text();
			await proc.exited;
		} catch (err) {
			// powershell.exe can be a Windows process reached either natively or
			// over WSL interop; if it doesn't reap cleanly, report a failed read
			// instead of surfacing an opaque bridge failure to the prompt.
			logger.warn(failureMessage, { error: String(err) });
			return null;
		} finally {
			clearTimeout(timer);
		}
		return proc.exitCode === 0 ? stdout : null;
	} catch {
		return null;
	}
}

// PowerShell one-liner that emits the clipboard text verbatim on stdout, or
// nothing when the clipboard holds no text. `[Console]::Out.Write` avoids the
// trailing newline Write-Output would add; output encoding is forced to UTF-8
// so non-ASCII text survives the interop boundary regardless of console
// codepage.
const POWERSHELL_TEXT_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[Console]::Out.Write([string](Get-Clipboard -Raw))
`;

/**
 * Read clipboard text through Windows PowerShell — native win32 or the WSL
 * host over interop.
 *
 * As with `readImageViaPowerShell`, WSL requests the Windows host's
 * selection before trying a local display. Forcing UTF-8 output
 * encoding keeps non-ASCII text intact regardless of the console codepage
 * (the legacy win32 `Get-Clipboard` shell-out mangled it), and `Bun.spawn`
 * keeps a cold PowerShell start off the TUI event loop.
 *
 * Returns null when the bridge fails; an empty string is a successful "no text" read.
 */
async function readTextViaPowerShell(): Promise<string | null> {
	const stdout = await runPowerShell(
		["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_TEXT_SCRIPT],
		"clipboard: powershell text read failed",
	);
	return stdout?.replaceAll("\r\n", "\n") ?? null;
}

// wl-paste's "nothing to paste" messages: wl-clipboard 2.2+, then the 1.0–2.1 wording.
const WL_PASTE_NO_TEXT =
	/Nothing is copied|Clipboard content is not available as requested type|No selection|No suitable type of content copied/;

async function readTextFromX11Clipboard(): Promise<string> {
	try {
		return await spawnCapture(["xclip", "-selection", "clipboard", "-o"]);
	} catch {
		return await spawnCapture(["xsel", "--clipboard", "--output"]);
	}
}

/**
 * Read an image from the system clipboard.
 *
 * Returns null on Termux (no image clipboard support) or when no display
 * server is available (headless/SSH without forwarding). Native Windows trusts
 * the native reader's "no image" answer — it returns null only when no bitmap
 * format is on the clipboard, and throws when one is present but undecodable —
 * so `powershell.exe` starts only after a throw and a text-only clipboard never
 * waits on a cold PowerShell start. WSL reaches the host clipboard through
 * `powershell.exe`.
 *
 * @returns A supported image payload or null when no image is available.
 */
export async function readImageFromClipboard(): Promise<ClipboardImage | null> {
	if (process.env.TERMUX_VERSION) {
		return null;
	}

	if (isWsl()) {
		const image = await readImageViaPowerShell();
		if (image) return image;
	}
	if (!hasDisplay()) return null;

	const wayland = process.platform === "linux" && Boolean(process.env.WAYLAND_DISPLAY);
	try {
		return (await nativeReadImageFromClipboard({ preserveEncoding: wayland })) ?? null;
	} catch (error) {
		if (process.platform === "win32") {
			logger.warn("clipboard: native Windows image read failed", { error: String(error) });
			return await readImageViaPowerShell();
		}
		if (wayland) {
			// A compositor without data-control can still serve a focused wl-paste surface.
			try {
				const offered = new Set((await spawnCapture(["wl-paste", "--list-types"])).split(/\r?\n/));
				for (const mimeType of SUPPORTED_IMAGE_MIME_TYPES) {
					if (!offered.has(mimeType)) continue;
					const data = await spawnCapture(["wl-paste", "--type", mimeType], { encoding: "bytes" });
					if (data.byteLength > 0) return { data, mimeType };
				}
			} catch {
				// Smart paste can still use the text selection.
			}
		}
		logger.warn("clipboard: failed to read clipboard image", { error: String(error) });
		return null;
	}
}

/**
 * Read plain text from the system clipboard.
 *
 * Native Windows reads through the native addon and only falls back to
 * `powershell.exe` when that read throws.
 */
export async function readTextFromClipboard(): Promise<string> {
	try {
		const p = process.platform;
		if (p === "darwin") return (await nativeReadTextFromClipboard()) ?? "";
		if (p === "win32") {
			try {
				return ((await nativeReadTextFromClipboard()) ?? "").replaceAll("\r\n", "\n");
			} catch (err) {
				logger.warn("clipboard: native Windows text read failed", { error: String(err) });
				return (await readTextViaPowerShell()) ?? "";
			}
		}
		if (process.env.TERMUX_VERSION) {
			return await spawnCapture(["termux-clipboard-get"]);
		}
		if (isWsl()) {
			const text = await readTextViaPowerShell();
			if (text !== null) return text;
		}
		if (!hasDisplay()) return "";
		try {
			return (await nativeReadTextFromClipboard()) ?? "";
		} catch {
			// Some compositors expose a selection only to focused client tools.
		}
		const hasWaylandDisplay = Boolean(process.env.WAYLAND_DISPLAY);
		const hasX11Display = Boolean(process.env.DISPLAY);
		if (hasWaylandDisplay) {
			try {
				return await spawnCapture(["wl-paste", "--type", "text", "--no-newline"]);
			} catch (wlError) {
				if (hasX11Display) {
					try {
						return await readTextFromX11Clipboard();
					} catch (error) {
						// wl-paste found no text (empty or image-only clipboard), so the X11
						// tools failing too (often just a missing xsel) is not worth a warning.
						if (WL_PASTE_NO_TEXT.test(String(wlError))) return "";
						throw error;
					}
				}
			}
		} else if (hasX11Display) {
			return await readTextFromX11Clipboard();
		}
	} catch (error) {
		logger.warn("clipboard: failed to read clipboard text", { error: String(error) });
	}
	return "";
}
