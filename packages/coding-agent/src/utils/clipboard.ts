import {
	type ClipboardImage,
	copyToClipboard as nativeCopyToClipboard,
	readImageFromClipboard as nativeReadImageFromClipboard,
	readTextFromClipboard as nativeReadTextFromClipboard,
} from "@oh-my-pi/pi-natives/clipboard";
import { OMP_RICHTEXT_MIME } from "../atoms/clipboard";
import { isSsh } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { activeTerminalDriver, writeTerminalSequence } from "@oh-my-pi/pi-tui/driver/session";
import { isWsl } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { SUPPORTED_IMAGE_MIME_TYPES } from "@oh-my-pi/pi-utils/mime";
import MAC_FILE_URL_SCRIPT from "./mac-file-urls.applescript" with { type: "text" };

type SpawnCaptureOptions = { input?: string; timeoutMs?: number; env?: Record<string, string | undefined> };

/**
 * Run a subprocess and capture its stdout without blocking the event loop.
 *
 * `readTextFromClipboard`, `readMacFileUrlsFromClipboard`, and the Termux copy
 * path all shell out to CLI clipboard tools. The synchronous `execSync` API
 * parks the render loop until the child exits or the timeout fires, so a hung
 * clipboard daemon freezes the TUI for the full 2000ms budget (#4235). This
 * helper mirrors the previous semantics — capture stdout, throw on non-zero
 * exit or timeout, forward optional stdin — but yields to the event loop while
 * the child runs.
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
		...(options.env ? { env: options.env } : {}),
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
 * Over SSH every backend reads a clipboard of the remote host (macOS `pbpaste`, the Windows host
 * behind WSL, Termux, a host-side X11/Wayland desktop). Even an X11-forwarded `DISPLAY` cannot be
 * trusted: a tmux session on the host keeps a stale `localhost:10.0` whose port a later SSH
 * session (possibly another user's) can own, so SSH never reads the system clipboard.
 */
export function isClipboardTerminalLocal(env: NodeJS.ProcessEnv = process.env): boolean {
	return !isSsh(env);
}

/**
 * True when `pbcopy(1)` would type this text as a document instead of as text:
 * it sniffs the leading bytes and puts input opening with a PDF (`%PDF-`),
 * EPS (`%!PS`), or RTF (`{\rtf`) header on the pasteboard as that data type.
 * A code block or diff whose first line is such a header must not go through it,
 * or a plain-text paste target receives document data — or nothing.
 */
function isPasteboardTypedByHeader(text: string): boolean {
	return text.startsWith("%PDF-") || text.startsWith("%!PS") || text.startsWith("{\\rtf");
}

/**
 * Read file paths from the macOS pasteboard's `public.file-url` representation.
 *
 * Used to reach the Finder `Cmd+C` pasteboard (which exposes only file URLs,
 * no plain text or raw image bytes) so an image-file clipboard can be attached
 * via {@link handleImagePathPaste} instead of falling through to "Clipboard is
 * empty". Returns an empty array on non-darwin platforms, when AppleScript is
 * unavailable, or when the pasteboard holds no file URLs.
 */
export async function readMacFileUrlsFromClipboard(): Promise<string[]> {
	if (process.platform !== "darwin") return [];
	try {
		const stdout = await spawnCapture(["osascript", "-"], { input: MAC_FILE_URL_SCRIPT });
		return stdout
			.split(/\r?\n/)
			.map(line => line.trim())
			.filter(line => line.length > 0);
	} catch (error) {
		logger.warn("clipboard: failed to read macOS file URLs", { error: String(error) });
		return [];
	}
}

let macClipboardWrite = Promise.resolve();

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
	// Keep pbcopy, document-header writes, and native fallbacks in invocation order.
	let releaseWrite: (() => void) | undefined;
	if (process.platform === "darwin") {
		const previousWrite = macClipboardWrite;
		const { promise, resolve } = Promise.withResolvers<void>();
		macClipboardWrite = promise;
		releaseWrite = resolve;
		await previousWrite;
	}

	// Also try native tools (best effort for local sessions)
	try {
		if (process.env.TERMUX_VERSION) {
			try {
				await spawnCapture(["termux-clipboard-set"], { input: text, timeoutMs: 5000 });
				return;
			} catch {
				// Fall through to native
			}
		}
		// macOS: prefer `pbcopy` over the in-process AppKit write, mirroring the
		// read path which already shells out to `pbpaste`. An in-process
		// NSPasteboard write logs
		// `-[NSPasteboard _setData:forType:index:usesPboardTypes:] returns false`
		// straight to stderr whenever it loses pasteboard ownership — during
		// process teardown, or to another app that writes at the same moment. The
		// copy itself is best-effort and the failure is swallowed here, but the
		// AppKit line still lands in the user's terminal. The child's stderr is
		// kept off the terminal by spawnCapture, and `pbcopy` ships with every macOS.
		//
		// Two `pbcopy(1)` behaviours are worked around. It types input by sniffing
		// the leading bytes: text opening with a PDF, EPS, or RTF header lands on the
		// pasteboard as that document type instead of as text, so such text keeps
		// the in-process write. And it decodes stdin per `LANG`, defaulting to
		// ASCII when unset, which mangles non-ASCII input under `LANG=C` or a bare
		// launchd/SSH environment — so the child gets an explicit UTF-8 locale.
		if (process.platform === "darwin" && !isPasteboardTypedByHeader(text)) {
			try {
				await spawnCapture(["pbcopy"], {
					input: text,
					timeoutMs: 5000,
					env: { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
				});
				return;
			} catch {
				// Fall through to native.
			}
		}

		await nativeCopyToClipboard(text);
	} catch {
		// Ignore — clipboard copy is best-effort
	} finally {
		releaseWrite?.();
	}
}

// PowerShell one-liner that emits the Windows clipboard image as base64-encoded
// PNG on stdout, or nothing when the clipboard does not hold image data. Used
// for native Windows fallback and WSL interop because arboard can miss host
// clipboard image payloads in those terminal paths.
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
 * Native Windows uses this as a fallback when arboard reports no image or
 * cannot access the clipboard. WSLg exposes a Wayland socket but no native
 * clipboard image transport, so arboard returns `ContentNotAvailable` there;
 * PowerShell, reached via WSL interop, can read the Windows clipboard directly
 * and round-trip the bitmap as PNG.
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
 * Same rationale as `readImageViaPowerShell`: under WSL, the WSLg Wayland
 * clipboard only works when `wl-clipboard` happens to be installed in the
 * distro, while `powershell.exe` is always reachable. Forcing UTF-8 output
 * encoding keeps non-ASCII text intact regardless of the console codepage
 * (the legacy win32 `Get-Clipboard` shell-out mangled it), and `Bun.spawn`
 * keeps a cold PowerShell start off the TUI event loop.
 *
 * Returns null when the bridge fails (WSL callers fall through to
 * wl-paste/xclip); an empty string is a successful "no text" read.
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

export type ClipboardSelection = "clipboard" | "primary";

export interface ReadClipboardTextOptions {
	readonly selection?: ClipboardSelection;
	readonly env?: NodeJS.ProcessEnv;
}

async function readTextFromX11Selection(
	selection: ClipboardSelection,
	spawnOptions?: SpawnCaptureOptions,
): Promise<string> {
	try {
		return await spawnCapture(["xclip", "-selection", selection, "-o"], spawnOptions);
	} catch {
		return await spawnCapture(["xsel", `--${selection}`, "--output"], spawnOptions);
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
		// Fall through: arboard may still succeed on a future WSLg release —
		// but only when we actually have a display server. Headless WSL has
		// no display, so arboard would reject anyway.
	}

	if (process.platform === "win32") {
		try {
			return (await nativeReadImageFromClipboard()) ?? null;
		} catch (err) {
			logger.warn("clipboard: native Windows image read failed", { error: String(err) });
			return await readImageViaPowerShell();
		}
	}

	if (process.platform === "linux" && process.env.WAYLAND_DISPLAY) {
		try {
			const offeredMimeTypes = new Set((await spawnCapture(["wl-paste", "--list-types"])).split(/\r?\n/));
			for (const mimeType of SUPPORTED_IMAGE_MIME_TYPES) {
				if (!offeredMimeTypes.has(mimeType)) continue;
				const data = await spawnCapture(["wl-paste", "--type", mimeType], { encoding: "bytes" });
				if (data.byteLength > 0) return { data, mimeType };
			}
		} catch {
			// Fall through when wl-clipboard is absent or no advertised image payload can be read.
		}
	}

	if (!hasDisplay()) {
		return null;
	}

	try {
		return (await nativeReadImageFromClipboard()) ?? null;
	} catch (error) {
		// Some selection owners make the native image read throw instead of
		// reporting "no image" — e.g. an xclip-written text-only selection
		// (arboard: "Unknown error ... incorrect type received from clipboard").
		// Treat a failed image read as "no image" so the caller's smart-paste
		// text fallback still delivers the clipboard content.
		logger.warn("clipboard: failed to read clipboard image", { error: String(error) });
		return null;
	}
}

/**
 * Read plain text from the system clipboard (`"clipboard"`) or Linux X11/Wayland
 * PRIMARY selection (`"primary"`, used for middle-click paste).
 *
 * Native Windows reads through the native addon and only falls back to
 * `powershell.exe` when that read throws. PRIMARY selection returns an empty
 * string on non-Linux platforms, remote SSH sessions, Termux, WSL, headless
 * environments, or when PRIMARY holds no text.
 */
export async function readTextFromClipboard(options?: ReadClipboardTextOptions): Promise<string> {
	const selection = options?.selection ?? "clipboard";
	const env = options?.env ?? process.env;
	const spawnOptions = options?.env ? { env: options.env } : undefined;
	if (
		selection === "primary" &&
		(process.platform !== "linux" ||
			!isClipboardTerminalLocal(env) ||
			env.TERMUX_VERSION ||
			isWsl(process.platform, env))
	) {
		return "";
	}
	try {
		if (selection === "clipboard") {
			const p = process.platform;
			if (p === "darwin") {
				return await spawnCapture(["pbpaste"], spawnOptions);
			}
			if (p === "win32") {
				try {
					return ((await nativeReadTextFromClipboard()) ?? "").replaceAll("\r\n", "\n");
				} catch (err) {
					logger.warn("clipboard: native Windows text read failed", { error: String(err) });
					return (await readTextViaPowerShell()) ?? "";
				}
			}
			if (env.TERMUX_VERSION) {
				return await spawnCapture(["termux-clipboard-get"], spawnOptions);
			}
			if (isWsl(process.platform, env)) {
				const text = await readTextViaPowerShell();
				if (text !== null) return text;
				// Bridge failed — fall through to the wl-paste/xclip paths below.
			}
		}
		const hasWaylandDisplay = Boolean(env.WAYLAND_DISPLAY);
		const hasX11Display = Boolean(env.DISPLAY);
		if (hasWaylandDisplay) {
			const wlArgs =
				selection === "primary"
					? ["wl-paste", "--primary", "--type", "text", "--no-newline"]
					: ["wl-paste", "--type", "text", "--no-newline"];
			try {
				return await spawnCapture(wlArgs, spawnOptions);
			} catch (wlError) {
				if (hasX11Display) {
					try {
						return await readTextFromX11Selection(selection, spawnOptions);
					} catch (error) {
						// wl-paste found no text (empty or image-only selection), so the X11
						// tools failing too (often just a missing xsel) is not worth a warning.
						if (WL_PASTE_NO_TEXT.test(String(wlError))) return "";
						throw error;
					}
				}
				if (selection === "primary") {
					if (WL_PASTE_NO_TEXT.test(String(wlError))) return "";
					throw wlError;
				}
			}
		} else if (hasX11Display) {
			return await readTextFromX11Selection(selection, spawnOptions);
		}
	} catch (error) {
		if (selection === "primary") {
			logger.debug("clipboard: PRIMARY selection unavailable or empty", { error: String(error) });
		} else {
			logger.warn("clipboard: failed to read clipboard text", { error: String(error) });
		}
	}
	return "";
}
