import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { type PdfPageImage, renderPdfPage } from "@oh-my-pi/pi-natives";
import { $which, peekFile, Serial, Snowflake, untilAborted, WhichCachePolicy } from "@oh-my-pi/pi-utils";
import type { ToolSession } from "../sdk";
import { readImageHeaderDimensions } from "../utils/image-resize";
import { isPdfHeader } from "../utils/markit";
import { resolveReadPath } from "./path-utils";
import { CHROMIUM_INSTALL_HINT, chromiumAvailability, NO_CHROME_FOR_TESTING_BUILD } from "./browser/launch";
import type { BrowserHandle } from "./browser/registry";
import type { ScreenshotResult } from "./browser/tab-protocol";
import { ToolAbortError, ToolError } from "./tool-errors";

const PDF_IMAGE_MEMBER_RE = /^(.*\.pdf):(.*)$/i;
const PDF_PAGE_MEMBER_PATTERN = "(?:p|page[-_]?)(\\d+)(?:[-_].*)?\\.png";
const PDF_PAGE_MEMBER_RE = new RegExp(`^${PDF_PAGE_MEMBER_PATTERN}$`, "i");
// An extensionless PDF file: any directory prefix, then a basename with no dot
// (a dotted basename stays an archive/member or SQLite path, never a PDF page read).
const PDF_BARE_PAGE_READ_RE = new RegExp(`^((?:.*\\/)?[^./:]+):${PDF_PAGE_MEMBER_PATTERN}$`, "i");
const PDF_RENDER_TIMEOUT_MS = 30_000;
// The viewer fits the page into the tab (`view=Fit`); a square viewport gives portrait and landscape pages
// the same long side. In the default 1024x576 tab a letter page came back 441x568, too small for 8 pt print.
const PDF_PAGE_LONG_SIDE = 874;
const PDF_VIEWPORT = { width: PDF_PAGE_LONG_SIDE, height: PDF_PAGE_LONG_SIDE, deviceScaleFactor: 1 };

// Chromium's PDF plugin paints in an out-of-process frame after navigation completes: wait for document
// dimensions, then cross compositor boundaries, or the screenshot can hold only the viewer shell. Capture the
// viewport: a full-page capture often comes back without the plugin's frame.
const PDF_SCREENSHOT_CODE = `
const viewerFrame = await wait(async () => {
	for (const frame of page.frames()) {
		try {
			// A frame the viewer adds can stay without a JavaScript context (its embed's), and an evaluate there never
			// settles: probe each one briefly, so the next poll reaches the viewer instead of waiting out the render.
			// Every poll probes afresh: one started before a frame's document can stay pending after the document
			// loads. The stuck ones (at most one per frame per second of the render's budget) end with the tab.
			const probe = frame.evaluate(() => {
				const viewer = document.querySelector("pdf-viewer");
				const toolbar = viewer?.shadowRoot?.querySelector("viewer-toolbar");
				const pageLength = toolbar
					?.shadowRoot?.querySelector("viewer-page-selector")
					?.shadowRoot?.querySelector("#pagelength")
					?.textContent;
				if (Number(pageLength) > 0 && !toolbar?.hasAttribute("loading_")) return true;

				const plugin = document.querySelector('embed[type="application/x-google-chrome-pdf"]');
				const sizer = document.querySelector("#sizer");
				return plugin !== null && sizer !== null && sizer.clientWidth > 0 && sizer.clientHeight > 0;
			});
			probe.catch(() => {});
			const loaded = await Promise.race([probe, Bun.sleep(1000).then(() => false)]);
			if (loaded) return frame;
		} catch {}
	}
	return false;
});
await page.screenshot({ type: "png" });
await viewerFrame.evaluate(async () => {
	for (let frame = 0; frame < 4; frame++) await new Promise(requestAnimationFrame);
});
return await tab.screenshot({ silent: true });
`;

/** A legacy PDF image-member path interpreted as a page screenshot request. */
export interface PdfImageReadTarget {
	pdfPath: string;
	member: string;
	/** One-indexed page inferred from names such as `p2-img0.png`; defaults to page 1. */
	page: number;
}

/** A page read's physical PDF input, separate from its public read identity. */
export interface PdfPageReadOptions {
	readPath: string;
	absolutePdfPath: string;
	page: number;
	pdfFileSize: number;
	question?: string;
	suffixResolution?: { from: string; to: string };
	signal?: AbortSignal;
}

/** The one-indexed page a member name such as `p2-img0.png` or `page-3.png` selects; `page1.png` defaults apply. */
function pageFromMember(member: string): number {
	const page = Number(PDF_PAGE_MEMBER_RE.exec(member)?.[1] ?? 1);
	return Number.isSafeInteger(page) && page > 0 ? page : 1;
}

/** Parse a former PDF image-member path as a page screenshot request. */
export function splitPdfImageReadPath(readPath: string): PdfImageReadTarget | null {
	const match = PDF_IMAGE_MEMBER_RE.exec(readPath);
	if (!match) return null;
	const member = match[2]!;
	return { pdfPath: match[1]!, member, page: pageFromMember(member) };
}

/** A `:page<N>.png` read against an extensionless local PDF file (content-addressed blob, git object). */
export function splitExtensionlessPdfPageReadPath(readPath: string): PdfImageReadTarget | null {
	const match = PDF_BARE_PAGE_READ_RE.exec(readPath);
	if (!match) return null;
	const pdfPath = match[1]!;
	// URLs and internal schemes never name a local PDF file. Without this guard
	// a path like `https://host/wiki/File:page2.png` would route as a page read
	// and raise the approval tier for an ordinary public page.
	if (pdfPath.includes("://") || /^www\./i.test(pdfPath)) return null;
	const member = readPath.slice(pdfPath.length + 1);
	return { pdfPath, member, page: pageFromMember(member) };
}

/** A `:page<N>.png` read for either a `.pdf`-named or extensionless local PDF. */
export function splitPdfPageReadPath(readPath: string): PdfImageReadTarget | null {
	return splitPdfImageReadPath(readPath) ?? splitExtensionlessPdfPageReadPath(readPath);
}

/** Whether `pdfPath` names a readable file starting with the PDF header, when it exists. */
async function resolvesToPdf(pdfPath: string, cwd: string): Promise<boolean> {
	if (pdfPath.includes("://") || /^www\./i.test(pdfPath)) return false;
	try {
		const absolutePath = await resolveReadPath(pdfPath, cwd);
		const header = await peekFile(absolutePath, 8, bytes => bytes);
		return header.byteLength > 0 && isPdfHeader(header);
	} catch {
		return false;
	}
}

/**
 * An extensionless `:page<N>.png` read whose base file actually is a local PDF.
 * Falls through to ordinary handling (ultimately a not-found error naming the
 * full input) when the base is missing or not a PDF, so a typo like
 * `notes:page2.png` never escalates to a PDF page render or exec approval.
 */
export async function splitLocalPdfPageReadPath(readPath: string, cwd: string): Promise<PdfImageReadTarget | null> {
	const candidate = splitExtensionlessPdfPageReadPath(readPath);
	if (!candidate) return null;
	return (await resolvesToPdf(candidate.pdfPath, cwd)) ? candidate : null;
}

/** A command-line PDF rasterizer on PATH: poppler's `pdftoppm` or MuPDF's `mutool`. */
interface PdfRasterizer {
	name: "pdftoppm" | "mutool";
	binary: string;
}

/** Looked up fresh on each render, so one installed after a failed render is used on the retry. */
function findPdfRasterizer(): PdfRasterizer | undefined {
	for (const name of ["pdftoppm", "mutool"] as const) {
		const binary = $which(name, { cache: WhichCachePolicy.Fresh });
		if (binary) return { name, binary };
	}
	return undefined;
}

/**
 * Render one PDF page to a PNG whose long side is {@link PDF_PAGE_LONG_SIDE}.
 *
 * The native addon's built-in rasterizer runs first: it needs no tool on the host, spawns no process, renders
 * identically on every machine, and reads the page count, so a page past the end fails the same way everywhere.
 * Only a document it cannot load or render falls back to an installed `pdftoppm` or `mutool`, whose parsers have
 * the longest track record with damaged and unusual files, then to the browser capability's shared headless
 * Chromium, which costs a browser launch.
 *
 * @throws ToolError for a page past the end, a timeout, or a document no available backend could render.
 */
export async function renderPdfPageScreenshot(
	session: ToolSession,
	absolutePdfPath: string,
	page: number,
	signal?: AbortSignal,
): Promise<ScreenshotResult> {
	let builtinFailure: string;
	try {
		return await renderPdfPageBuiltin(absolutePdfPath, page, signal);
	} catch (error) {
		if (error instanceof ToolError || error instanceof ToolAbortError) throw error;
		builtinFailure = error instanceof Error ? error.message : String(error);
	}
	const rasterizer = findPdfRasterizer();
	if (rasterizer) return await rasterizePdfPage(rasterizer, absolutePdfPath, page, signal);
	if ((await chromiumAvailability()) === "unavailable") {
		throw new ToolError(
			`The built-in renderer could not render PDF page ${page} (${builtinFailure}), and no fallback is available: pdftoppm (poppler-utils), mutool (mupdf-tools) and Chromium are not installed, and ${NO_CHROME_FOR_TESTING_BUILD}. ` +
				`Install poppler-utils (e.g. \`apt-get install poppler-utils\`) and retry. Alternatively: ${CHROMIUM_INSTALL_HINT}`,
		);
	}
	return await renderPdfPageInChromium(session, absolutePdfPath, page, signal);
}

/** The native rasterizer's rejection `code` for a page past the end of the document. */
const PDF_PAGE_RANGE_ERROR_CODE = "ERR_PDF_PAGE_RANGE";

/**
 * Render one PDF page with the native addon's built-in rasterizer.
 *
 * @throws ToolError for a page past the end or a timeout; other rejections (a document it cannot load or render)
 * pass through for the caller to fall back on.
 */
async function renderPdfPageBuiltin(
	absolutePdfPath: string,
	page: number,
	signal?: AbortSignal,
): Promise<ScreenshotResult> {
	const timeoutSignal = AbortSignal.timeout(PDF_RENDER_TIMEOUT_MS);
	const renderSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	let image: PdfPageImage;
	try {
		image = await untilAborted(renderSignal, () => renderPdfPage(absolutePdfPath, page, PDF_PAGE_LONG_SIDE));
	} catch (error) {
		if (signal?.aborted) throw new ToolAbortError();
		if (timeoutSignal.aborted) throw new ToolError(`Timed out rendering PDF page ${page}.`);
		if (error instanceof Error && "code" in error && error.code === PDF_PAGE_RANGE_ERROR_CODE) {
			throw new ToolError(error.message);
		}
		throw error;
	}
	const dest = path.join(os.tmpdir(), `omp-pdf-page-${Snowflake.next()}.png`);
	await Bun.write(dest, image.png);
	return { dest, mimeType: "image/png", bytes: image.png.length, width: image.width, height: image.height };
}

async function rasterizePdfPage(
	rasterizer: PdfRasterizer,
	absolutePdfPath: string,
	page: number,
	signal?: AbortSignal,
): Promise<ScreenshotResult> {
	const timeoutSignal = AbortSignal.timeout(PDF_RENDER_TIMEOUT_MS);
	const renderSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	const stem = path.join(os.tmpdir(), `omp-pdf-page-${Snowflake.next()}`);
	const dest = `${stem}.png`;
	const side = String(PDF_PAGE_LONG_SIDE);
	const pageArg = String(page);
	const argv =
		rasterizer.name === "pdftoppm"
			? [
					rasterizer.binary,
					"-f",
					pageArg,
					"-l",
					pageArg,
					"-png",
					"-singlefile",
					"-scale-to",
					side,
					absolutePdfPath,
					stem,
				]
			: // Without `-f`, `-w` and `-h` bound the page and keep its aspect ratio.
				[rasterizer.binary, "draw", "-F", "png", "-o", dest, "-w", side, "-h", side, absolutePdfPath, pageArg];
	const child = Bun.spawn(argv, {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
		signal: renderSignal,
		killSignal: "SIGKILL",
	});
	const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
	if (signal?.aborted) throw new ToolAbortError();
	if (timeoutSignal.aborted) throw new ToolError(`Timed out rendering PDF page ${page} with ${rasterizer.name}.`);
	const bytes = await Bun.file(dest)
		.bytes()
		.catch(() => undefined);
	const dimensions = bytes && readImageHeaderDimensions(bytes);
	if (exitCode !== 0 || !bytes || !dimensions) {
		await fs.rm(dest, { force: true });
		const detail = stderr.trim().slice(-300);
		throw new ToolError(
			`${rasterizer.name} could not render PDF page ${page} (exit ${exitCode})${detail ? `: ${detail}` : "; the page may be past the end of the document."}`,
		);
	}
	return {
		dest,
		mimeType: dimensions.mimeType,
		bytes: bytes.length,
		width: dimensions.width,
		height: dimensions.height,
	};
}

/**
 * Chromium's PDF viewer can stall for good when two tabs start it at once: its frame, or the plugin frame inside
 * it, stays blank, and no wait outlasts that. Renders take turns.
 */
const chromiumRenders = new Serial();

/** Render one PDF page through the browser capability's shared headless Chromium, after any render before it. */
export async function renderPdfPageInChromium(
	session: ToolSession,
	absolutePdfPath: string,
	page: number,
	signal?: AbortSignal,
): Promise<ScreenshotResult> {
	try {
		return await untilAborted(signal, () =>
			chromiumRenders.run(() => renderPdfPageInTab(session, absolutePdfPath, page, signal)),
		);
	} catch (error) {
		if (signal?.aborted) throw new ToolAbortError();
		throw error;
	}
}

async function renderPdfPageInTab(
	session: ToolSession,
	absolutePdfPath: string,
	page: number,
	signal?: AbortSignal,
): Promise<ScreenshotResult> {
	const [{ acquireBrowser, holdBrowser, releaseBrowser }, { acquireTab, releaseTab, runInTab }] = await Promise.all([
		import("./browser/registry"),
		import("./browser/tab-supervisor"),
	]);
	// Aborted while it waited its turn.
	if (signal?.aborted) throw new ToolAbortError();
	// `acquireTab` counts its worker-init time against this same budget instead of restarting the clock.
	const deadlineStart = performance.now();
	const timeoutSignal = AbortSignal.timeout(PDF_RENDER_TIMEOUT_MS);
	const renderSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	const tabName = `read-pdf-${Bun.randomUUIDv7()}`;
	const url = pathToFileURL(absolutePdfPath);
	url.hash = `page=${page}&toolbar=0&navpanes=0&view=Fit`;

	let leased: BrowserHandle | undefined;
	try {
		const browser = await untilAborted(renderSignal, () =>
			acquireBrowser({ kind: "headless", headless: true }, { cwd: session.cwd, signal: renderSignal }),
		);
		holdBrowser(browser);
		leased = browser;
		await untilAborted(renderSignal, () =>
			acquireTab(tabName, browser, {
				url: url.href,
				viewport: PDF_VIEWPORT,
				waitUntil: "load",
				timeoutMs: PDF_RENDER_TIMEOUT_MS,
				deadlineStartMs: deadlineStart,
				signal: renderSignal,
				ownerSessionId: session.getEvalKernelOwnerId?.() ?? undefined,
			}),
		);
		await releaseBrowser(browser, { kill: false });
		leased = undefined;

		const result = await runInTab(tabName, {
			code: PDF_SCREENSHOT_CODE,
			timeoutMs: PDF_RENDER_TIMEOUT_MS,
			signal: renderSignal,
			session,
		});
		const screenshot = result.screenshots.at(-1);
		if (!screenshot) throw new ToolError(`Chromium did not capture PDF page ${page}.`);
		return screenshot;
	} catch (error) {
		if (signal?.aborted) throw new ToolAbortError();
		if (timeoutSignal.aborted) throw new ToolError(`Timed out rendering PDF page ${page} in Chromium.`);
		throw error;
	} finally {
		try {
			// A timed-out navigation keeps the published tab, so release it by name.
			await releaseTab(tabName, { kill: false });
		} finally {
			if (leased) await releaseBrowser(leased, { kill: false });
		}
	}
}
