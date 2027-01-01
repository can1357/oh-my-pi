import { afterEach, describe, expect, it, vi } from "bun:test";
import { once } from "node:events";
import { createConnection } from "node:net";
import * as vm from "node:vm";
import { TempDir } from "@oh-my-pi/pi-utils";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import { startCallbackFlow } from "./helpers/uai2";

/**
 * Regression harness for #4418 — the `/launch` route gives UIs a short copy
 * target that survives TUI truncation of the full (~260+ char) authorize URL.
 */
const launchFlow = (options: { callbackPath?: string; redirectUri?: string } = {}) =>
	startCallbackFlow({ preferredPort: 0, allowPortFallback: true, ...options });

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("OAuthCallbackFlow /launch route", () => {
	it("advertises a short launch URL that 302s to the pending authorization URL, and 404s other paths", async () => {
		const { info, stop } = await launchFlow();
		try {
			expect(info.launchUrl).toMatch(/^http:\/\/localhost:\d+\/launch$/);
			expect(info.launchUrl!.length).toBeLessThan(40);
			const response = await fetch(info.launchUrl!, { redirect: "manual" });
			expect(response.status).toBe(302);
			expect(response.headers.get("location")).toBe(info.url);
			expect((await fetch(`${new URL(info.launchUrl!).origin}/nope`)).status).toBe(404);
		} finally {
			await stop();
		}
	});

	it("stops answering /launch once the flow completes so no stale URL is redirected", async () => {
		const { info, stop } = await launchFlow();
		await stop();
		// A parallel test may have reclaimed the freed port; any answer but our redirect is fine.
		const answer = await fetch(info.launchUrl!, { redirect: "manual" }).catch(() => null);
		expect(answer?.headers.get("location") ?? null).not.toBe(info.url);
	});

	it("shows manual-close guidance when the browser refuses to close the success tab", async () => {
		const { redirectUri, state, login } = await launchFlow();
		const callbackResponse = await fetch(`${redirectUri}?code=test-code&state=${encodeURIComponent(state)}`);
		expect(callbackResponse.status).toBe(200);
		const html = await callbackResponse.text();
		await login;

		vi.useFakeTimers();
		const { document, window } = parseHTML(html);
		const closeWindow = vi.fn();
		Object.defineProperty(window, "close", { value: closeWindow, configurable: true });
		const pageScript = document.querySelector("script:not([type])");
		if (!pageScript?.textContent) throw new Error("OAuth callback page is missing its executable script");
		vm.runInContext(
			pageScript.textContent,
			vm.createContext({ window, document, URLSearchParams, setTimeout, clearTimeout }),
		);

		expect(closeWindow).toHaveBeenCalledTimes(1);
		expect(document.querySelector(".btn")).not.toBeNull();
		expect(document.getElementById("message")?.textContent).toBe("You have successfully logged in.");
		vi.advanceTimersByTime(299);
		expect(document.querySelector(".btn")).not.toBeNull();
		vi.advanceTimersByTime(1);
		expect(document.querySelector(".btn")).toBeNull();
		expect(document.getElementById("message")?.textContent).toBe(
			"You have successfully logged in.Please close this tab manually.",
		);
	});

	it.skipIf(process.platform === "win32")(
		"sends the success page and closes silent SSH-side connections",
		async () => {
			using dir = TempDir.createSync("oauth-");
			const unix = dir.join("callback.sock");
			const port = 1455;
			const { state, redirectUri, login, stop } = await startCallbackFlow(
				{ preferredPort: port },
				{ callbackSocketPath: unix },
			);
			const idle = createConnection(unix);
			idle.resume();
			try {
				await once(idle, "connect");
				const closed = once(idle, "close");
				expect(new URL(redirectUri).port).toBe(`${port}`);
				const response = await fetch(`${redirectUri}?code=test-code&state=${encodeURIComponent(state)}`, { unix });
				expect(response.status).toBe(200);
				expect(await response.text()).toContain("Authentication successful");
				expect((await login).access).toBe("access-test-code");
				await closed;
			} finally {
				idle.destroy();
				await stop();
			}
		},
	);

	it("suppresses launchUrl and routes /launch to the callback handler when callbackPath is /launch", async () => {
		const { info, redirectUri, state, stop } = await launchFlow({ callbackPath: "/launch" });
		try {
			expect(info.launchUrl).toBeUndefined();
			expect(redirectUri).toMatch(/^http:\/\/localhost:\d+\/launch$/);
			const response = await fetch(`${redirectUri}?code=test-code&state=${encodeURIComponent(state)}`, {
				redirect: "manual",
			});
			// The callback page (200), never a self-redirect.
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toContain("text/html");
		} finally {
			await stop();
		}
	});

	it.each([
		// Base class does not derive callbackPath from redirectUri; the guard must still catch it.
		["a loopback /launch redirectUri", "http://localhost:14599/launch"],
		// GitLab Duo: parses as a URL, so the guard must check scheme/host.
		["a custom-scheme redirect", "vscode://gitlab.gitlab-workflow/authentication"],
		["a fixed non-loopback HTTP redirect", "https://auth.example.com/oauth/callback"],
	])("suppresses launchUrl for %s", async (_, redirectUri) => {
		const { info, stop } = await launchFlow({ redirectUri });
		await stop();
		expect(info.launchUrl).toBeUndefined();
	});
});
