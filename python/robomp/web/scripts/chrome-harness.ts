/**
 * Headless-Chrome plumbing shared by the robomp lifecycle-card verification scripts
 * (`verify-cards.ts` against mocked status, `verify-live.ts` against a seeded server).
 */
import * as fs from "node:fs/promises";
import type { Page } from "puppeteer-core";

/** Viewport every verification run starts from. */
export const VIEWPORT = { width: 1280, height: 720, deviceScaleFactor: 1 } as const;

/**
 * Resolve a Chrome/Chromium binary. Walks the explicit path, PATH lookups via Bun.which, and
 * well-known absolute locations; each candidate is confirmed with fs.stat so a directory or
 * stale entry never wins.
 */
export async function resolveChrome(explicit: string | undefined): Promise<string> {
	const candidates: string[] = [];
	const fromEnv = explicit ?? process.env.PUPPETEER_EXECUTABLE_PATH ?? process.env.CHROME_PATH;
	if (fromEnv) candidates.push(fromEnv);
	for (const name of ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "chrome"]) {
		const found = Bun.which(name);
		if (found) candidates.push(found);
	}
	candidates.push(
		"/usr/bin/google-chrome-stable",
		"/usr/bin/google-chrome",
		"/usr/bin/chromium",
		"/usr/bin/chromium-browser",
		"/snap/bin/chromium",
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	);
	for (const candidate of candidates) {
		try {
			const stat = await fs.stat(candidate);
			if (stat.isFile()) return candidate;
		} catch {
			// not present — try the next candidate
		}
	}
	throw new Error("No Chrome/Chromium found. Pass --chrome <path> or set PUPPETEER_EXECUTABLE_PATH.");
}

/** Persist `theme` the way the console's theme toggle does, then reload so it applies from first paint. */
export async function applyTheme(page: Page, theme: "dark" | "light"): Promise<void> {
	await page.evaluate(name => {
		localStorage.setItem("omp-robomp-theme", name);
		document.documentElement.dataset.theme = name;
		document.documentElement.style.colorScheme = name;
	}, theme);
	await page.reload({ waitUntil: "networkidle0" });
}

/** Click the cancel (danger) button of the card whose id contains `cardKey`, answering its confirm with `accept`. */
export async function clickCardCancel(page: Page, cardKey: string, accept: boolean): Promise<void> {
	await page.evaluate(
		(key, answer) => {
			window.confirm = () => answer;
			const card = Array.from(document.querySelectorAll(".rmp-card")).find(c =>
				c.querySelector(".rmp-card-id")?.textContent?.includes(key),
			);
			const btn = card?.querySelector("button.danger") as HTMLElement | null;
			btn?.click();
		},
		cardKey,
		accept,
	);
}
