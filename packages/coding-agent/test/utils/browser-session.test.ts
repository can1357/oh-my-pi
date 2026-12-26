import { afterEach, describe, expect, it, vi } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { LoginCancelledError } from "@oh-my-pi/pi-ai/error";
import * as launchModule from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { captureBrowserSession } from "@oh-my-pi/pi-coding-agent/utils/browser-session";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { Browser, LaunchOptions, PuppeteerNode } from "puppeteer-core";

const SIGN_IN_OWNER = path.resolve(import.meta.dir, "../fixtures/sign-in-browser-owner.ts");

const request = {
	url: "https://www.perplexity.ai/auth/signin",
	cookieNames: ["__Secure-next-auth.session-token", "next-auth.session-token"],
};
const profiles: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(profiles.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

function browserFixture() {
	const readCookies = vi.fn(async () => ({
		cookies: [
			{ name: "csrf", value: "other-cookie" },
			{ name: "next-auth.session-token", value: "alternate-session" },
			{ name: "__Secure-next-auth.session-token", value: "secret-session" },
		],
	}));
	const page = Object.assign(new EventEmitter(), {
		goto: vi.fn(async () => null),
		bringToFront: async () => {},
		createCDPSession: async () => ({ send: readCookies }),
	});
	const browser = Object.assign(new EventEmitter(), {
		connected: true,
		createBrowserContext: async () => ({ newPage: async () => page }),
		process: () => null,
		close: vi.fn(async () => {
			browser.connected = false;
			browser.emit("disconnected");
		}),
	});
	const launchBrowser = async (options: LaunchOptions) => {
		const dir = options.args?.find(arg => arg.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length);
		if (!dir) throw new Error("An owned browser profile is required");
		profiles.push(dir);
		await Bun.write(path.join(dir, "test-browser-state"), "temporary state");
		return browser as unknown as Browser;
	};
	const launch = vi.fn(launchBrowser);
	vi.spyOn(launchModule, "ensureSignInChromiumExecutable").mockResolvedValue("/fake/chromium");
	const load = vi.spyOn(launchModule, "loadPuppeteer").mockResolvedValue({ launch } as unknown as PuppeteerNode);
	return { browser, page, readCookies, launch, launchBrowser, load };
}

/** The owned browser closed and its profile dirs are gone. */
async function expectClosedAndRemoved(fixture: { browser: { connected: boolean } }) {
	expect(fixture.browser.connected).toBe(false);
	for (const profile of profiles) await expect(fs.stat(profile)).rejects.toMatchObject({ code: "ENOENT" });
}

describe("browser session capture", () => {
	it("prefers the secure cookie and removes the owned browser state", async () => {
		const fixture = browserFixture();
		await expect(captureBrowserSession(request)).resolves.toBe("secret-session");
		expect(fixture.readCookies).toHaveBeenCalledWith("Network.getCookies", { urls: [request.url] });
		await expectClosedAndRemoved(fixture);
	});

	it("launches Chromium outside automation mode with sandbox and TLS checks intact", async () => {
		const puppeteer = await launchModule.loadPuppeteer();
		const fixture = browserFixture();
		await captureBrowserSession(request);
		const options = fixture.launch.mock.calls[0][0];
		const ignored = options.ignoreDefaultArgs;
		if (!Array.isArray(ignored)) throw new Error("Sign-in launch must filter Puppeteer defaults selectively");
		// Same filtering Puppeteer applies when building the Chromium command line.
		const argv = (await puppeteer.defaultArgs(options)).filter(arg => !ignored.includes(arg));
		// Google sign-in rejects automation-controlled browsers as "may not be secure" (#16141).
		expect(argv).not.toContain("--enable-automation");
		expect(argv).toContain("--disable-blink-features=AutomationControlled");
		for (const flag of ["--no-sandbox", "--disable-setuid-sandbox", "--ignore-certificate-errors"]) {
			expect(argv).not.toContain(flag);
		}
	});

	it.each([
		["the secure cookie is absent", [{ name: "csrf", value: "other-cookie" }]],
		["the preferred cookie is empty", [{ name: "__Secure-next-auth.session-token", value: "" }]],
	])("captures the unprefixed Perplexity session when %s", async (_name, cookies) => {
		const fixture = browserFixture();
		fixture.readCookies.mockResolvedValue({
			cookies: [...cookies, { name: "next-auth.session-token", value: "alternate-session" }],
		});
		await expect(captureBrowserSession(request, AbortSignal.timeout(1_000))).resolves.toBe("alternate-session");
		await expectClosedAndRemoved(fixture);
	});

	it("does not launch a browser for an already cancelled login", async () => {
		const fixture = browserFixture();
		const controller = new AbortController();
		controller.abort();
		await expect(captureBrowserSession(request, controller.signal)).rejects.toBeInstanceOf(LoginCancelledError);
		expect(fixture.load).not.toHaveBeenCalled();
	});

	it("cleans up a browser whose launch resolves after cancellation", async () => {
		const fixture = browserFixture();
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		fixture.launch.mockImplementation(async options => {
			const browser = await fixture.launchBrowser(options);
			started.resolve();
			await resume.promise;
			return browser;
		});
		const controller = new AbortController();
		const result = captureBrowserSession(request, controller.signal);
		await started.promise;
		controller.abort();
		resume.resolve();
		await expect(result).rejects.toBeInstanceOf(LoginCancelledError);
		await expectClosedAndRemoved(fixture);
	});

	it("cancels a pending navigation and closes the owned browser", async () => {
		const fixture = browserFixture();
		const started = Promise.withResolvers<void>();
		const navigation = Promise.withResolvers<null>();
		fixture.page.goto.mockImplementation(() => {
			started.resolve();
			return navigation.promise;
		});
		const controller = new AbortController();
		try {
			const result = captureBrowserSession(request, controller.signal);
			await started.promise;
			controller.abort();
			await expect(result).rejects.toBeInstanceOf(LoginCancelledError);
			await expectClosedAndRemoved(fixture);
		} finally {
			navigation.resolve(null);
		}
	});

	it("reports a closed login window instead of waiting for a session", async () => {
		const fixture = browserFixture();
		fixture.page.goto.mockImplementation(async () => {
			fixture.page.emit("close");
			return null;
		});
		await expect(captureBrowserSession(request)).rejects.toThrow(/window closed/i);
		await expectClosedAndRemoved(fixture);
	});

	it("surfaces cookie-read failures instead of silently retrying", async () => {
		const fixture = browserFixture();
		const failure = new Error("CDP request failed");
		fixture.readCookies.mockRejectedValue(failure);
		await expect(captureBrowserSession(request)).rejects.toBe(failure);
		await expectClosedAndRemoved(fixture);
	});

	it("times out a login without a session and removes the browser state", async () => {
		const fixture = browserFixture();
		const timeout = new AbortController();
		vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal);
		const waiting = Promise.withResolvers<void>();
		fixture.readCookies.mockImplementation(async () => {
			waiting.resolve();
			return { cookies: [] };
		});
		const result = captureBrowserSession(request);
		await waiting.promise;
		timeout.abort();
		await expect(result).rejects.toThrow(/timed out/i);
		await expectClosedAndRemoved(fixture);
	});

	it.skipIf(process.platform === "win32")("leaves no browser state when omp exits during the login", async () => {
		await using root = await TempDir.create("@omp-sign-in-exit-");
		// Tells the process that launched it once it is started on the profile, then never answers until that one exits.
		const browser = root.join("browser");
		await Bun.write(
			browser,
			'#!/bin/sh\ncase "$*" in *omp-sso-profile-*) kill -USR2 $PPID ;; esac\nexec cat <&3 >/dev/null\n',
		);
		await fs.chmod(browser, 0o755);
		const tmp = root.join("tmp");
		await fs.mkdir(tmp);
		const owner = Bun.spawn([process.execPath, SIGN_IN_OWNER], {
			env: { ...process.env, TMPDIR: tmp, PUPPETEER_EXECUTABLE_PATH: browser },
			stdout: "inherit",
			stderr: "inherit",
		});
		expect(await owner.exited).toBe(0);
		expect((await fs.readdir(tmp)).filter(name => name.startsWith("omp-sso-profile-"))).toEqual([]);
	});
});
