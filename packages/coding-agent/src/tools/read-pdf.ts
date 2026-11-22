import { pathToFileURL } from "node:url";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { withReadableCopy } from "../sandbox/file-access";
import type { ToolSession } from "../sdk";
import type { BrowserHandle } from "./browser/registry";
import type { ScreenshotResult } from "./browser/tab-protocol";
import { ToolAbortError, ToolError } from "./tool-errors";

const PDF_IMAGE_MEMBER_RE = /^(.*\.pdf):(.*)$/i;
const PDF_PAGE_MEMBER_RE = /^(?:p|page[-_]?)(\d+)(?:[-_].*)?\.png$/i;
const PDF_RENDER_TIMEOUT_MS = 30_000;
// The viewer fits the page into the tab (`view=Fit`); a square viewport gives portrait and landscape pages
// the same long side. In the default 1024x576 tab a letter page came back 441x568, too small for 8 pt print.
const PDF_VIEWPORT = { width: 874, height: 874, deviceScaleFactor: 1 };

// Chromium's PDF plugin paints in an out-of-process frame after navigation completes: wait for document
// dimensions, then cross compositor boundaries, or the screenshot can hold only the viewer shell. Capture the
// viewport: a full-page capture often comes back without the plugin's frame.
const PDF_SCREENSHOT_CODE = `
const viewerFrame = await wait(async () => {
	for (const frame of page.frames()) {
		try {
			const loaded = await frame.evaluate(() => {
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

/** Parse a former PDF image-member path as a Chromium page screenshot request. */
export function splitPdfImageReadPath(readPath: string): PdfImageReadTarget | null {
	const match = PDF_IMAGE_MEMBER_RE.exec(readPath);
	if (!match) return null;
	const member = match[2]!;
	const page = Number(PDF_PAGE_MEMBER_RE.exec(member)?.[1] ?? 1);
	return { pdfPath: match[1]!, member, page: Number.isSafeInteger(page) && page > 0 ? page : 1 };
}

/**
 * Render one PDF page through the browser capability's shared headless Chromium. Chromium opens
 * the PDF itself, outside any container, so a contained call hands it a private copy of the bytes
 * read through the verified handle instead of the path.
 */
export function renderPdfPageScreenshot(
	session: ToolSession,
	absolutePdfPath: string,
	page: number,
	signal?: AbortSignal,
): Promise<ScreenshotResult> {
	return withReadableCopy(absolutePdfPath, "input.pdf", pdfPath => renderPdfFilePage(session, pdfPath, page, signal));
}

async function renderPdfFilePage(
	session: ToolSession,
	absolutePdfPath: string,
	page: number,
	signal?: AbortSignal,
): Promise<ScreenshotResult> {
	const [{ acquireBrowser, holdBrowser, releaseBrowser }, { acquireTab, releaseTab, runInTab }] = await Promise.all([
		import("./browser/registry"),
		import("./browser/tab-supervisor"),
	]);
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
