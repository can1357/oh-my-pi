import { afterAll, beforeAll } from "bun:test";
import {
	closeLaunchedBrowser,
	type LaunchHeadlessResult,
	launchHeadlessBrowser,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { Server } from "bun";
import { chromiumAvailable } from "../tools/chromium-probe";

const available = await chromiumAvailable();

interface BrowserOptions {
	args?: string[];
	hostname?: string;
	html?: string;
	otherHtml?: string;
	route?(request: Request): Response | undefined;
}

export function browserFixture(options: BrowserOptions = {}) {
	let launched: LaunchHeadlessResult;
	let server: Server<undefined> | undefined;
	let other: Server<undefined> | undefined;
	const headers = { "content-type": "text/html" };

	beforeAll(async () => {
		if (!available) return;
		server = Bun.serve({
			port: 0,
			hostname: options.hostname ?? "127.0.0.1",
			fetch: request => options.route?.(request) ?? new Response(options.html ?? "<!doctype html>", { headers }),
		});
		if (options.otherHtml !== undefined) {
			other = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: () => new Response(options.otherHtml, { headers }),
			});
		}
		launched = await launchHeadlessBrowser({ headless: true, args: options.args });
	}, 60_000);

	afterAll(async () => {
		try {
			if (launched) await closeLaunchedBrowser(launched);
		} finally {
			server?.stop(true);
			other?.stop(true);
		}
	});

	const fixture = {
		available,
		get browser() {
			return launched.browser;
		},
		get url() {
			return server!.url.href;
		},
		get otherUrl() {
			return other!.url.href;
		},
		async open(scripts: readonly string[] = []) {
			const page = await fixture.browser.newPage();
			try {
				for (const script of scripts) await page.evaluateOnNewDocument(script);
				await page.goto(fixture.url);
				return page;
			} catch (error) {
				await page.close();
				throw error;
			}
		},
		async probe<T>(script: string, scripts: readonly string[]): Promise<T> {
			const page = await fixture.open(scripts);
			try {
				return (await page.evaluate(script)) as T;
			} finally {
				await page.close();
			}
		},
	};
	return fixture;
}
