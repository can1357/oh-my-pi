import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as oauth from "@oh-my-pi/pi-ai/oauth";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { signal } from "@oh-my-pi/pi-tui";
import { cellGrid } from "@oh-my-pi/pi-tui/testing/cells";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { LoginDialog, LoginDialogState } from "../../../src/ui/overlays/panels/login-dialog";
import { signInScene } from "../../../src/ui/setup/scenes/sign-in";
import { fakeHost, sceneContext } from "../../ui/setup/host";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

describe("login dialog", () => {
	it("uses a grouped method's sign-in title and keeps its browser link usable", async () => {
		const opened: string[] = [];
		const title = "Sign in to Example with your subscription";
		const providers = spyOn(oauth, "getOAuthProviders").mockReturnValue([
			{
				id: "example-subscription",
				name: title,
				available: true,
				loginGroup: { title: "Example", label: "Choose an Example sign-in method", order: 1 },
			},
		]);
		let state: LoginDialogState;
		try {
			state = new LoginDialogState(
				"example-subscription",
				() => {},
				url => opened.push(url),
			);
		} finally {
			providers.mockRestore();
		}
		// #22259: the real provider URL is far longer than the dialog width, so the
		// display has to keep every wrapped row and copy back the complete URL.
		const url =
			"https://accounts.example.com/authorize?client_id=test&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcallback&scope=openid+profile+email+offline_access&state=" +
			"c".repeat(96);
		const prompt = "Paste the address from your browser (or the code it shows):";
		state.showAuth(url);
		const answer = state.showManualInput(prompt);
		const term = createTestTerminal(() => ({ layer: LoginDialog({ state }) }), {
			columns: 80,
			rows: 24,
			theme: loadThemeSync("dark"),
			capabilities: { hyperlinks: true },
		});
		try {
			const screen = term.screen().join("\n");
			expect(screen).toContain(title);
			expect(screen).not.toContain(`Login to ${title}`);
			expect(screen).toContain("accounts.example.com");
			expect(screen).toContain(prompt);
			// The grouped label must not replace the URL: every row links to it and the
			// rows join back into the exact URL a terminal selection copies.
			const grid = cellGrid(term.rows());
			const urlRows = grid
				.filter(row => row[0]?.link === url)
				.map(row =>
					row
						.filter(cell => cell.link === url)
						.map(cell => cell.ch)
						.join(""),
				);
			expect(urlRows.length).toBeGreaterThan(1);
			expect(urlRows.map(text => text.trim()).join("")).toBe(url);
			// The grouped label must not take a row of its own either.
			expect(term.screen().some(row => row.trim() === "Open sign-in page")).toBe(false);
			expect(opened).toEqual([url]);

			const pastedAddress = "http://127.0.0.1:3210/oauth2callback?code=example";
			state.paste(pastedAddress);
			state.submit();
			expect(await answer).toBe(pastedAddress);
		} finally {
			term.dispose();
		}
	});

	it("opens the authorization URL and links every wrapped URL row to the complete URL", () => {
		const opened: string[] = [];
		const state = new LoginDialogState(
			"openrouter",
			() => {},
			url => opened.push(url),
		);
		const authorizationUrl =
			"https://accounts.google.com/o/oauth2/v2/auth?client_id=x&response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51121%2Foauth-callback&scope=cloud-platform&state=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

		state.showAuth(authorizationUrl);
		const term = createTestTerminal(() => ({ layer: LoginDialog({ state }) }), {
			columns: 40,
			rows: 40,
			theme: loadThemeSync("dark"),
			capabilities: { hyperlinks: true },
		});
		try {
			// The URL rows: unframed under the box, linked from their first cell on.
			const grid = cellGrid(term.rows());
			const urlRows = grid
				.filter(row => row[0]?.link === authorizationUrl)
				.map(row =>
					row
						.filter(cell => cell.link === authorizationUrl)
						.map(cell => cell.ch)
						.join(""),
				);

			expect(urlRows.length).toBeGreaterThan(1);
			expect(urlRows.map(text => text.trim()).join("")).toBe(authorizationUrl);
			expect(opened).toEqual([authorizationUrl]);
		} finally {
			term.dispose();
		}
	});

	it("lets a terminal selection of the wrapped URL copy only the URL", () => {
		const state = new LoginDialogState(
			"openrouter",
			() => {},
			() => {},
		);
		const authorizationUrl =
			"https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&scope=openid+profile+email+offline_access&state=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		state.showAuth(authorizationUrl, undefined, "http://localhost:1455/start");
		const term = createTestTerminal(() => ({ layer: LoginDialog({ state }) }), {
			columns: 60,
			rows: 40,
			theme: loadThemeSync("dark"),
		});
		try {
			// A drag from the URL's first character to its last: the rest of the first row, then whole rows,
			// with each row's trailing blanks dropped and line breaks removed (as browsers do on paste).
			const screen = term.screen();
			const top = screen.findIndex(row => row.includes("https://auth.openai.com"));
			expect(top).not.toBe(-1);
			let copied = screen[top]!.slice(screen[top]!.indexOf("https://")).trimEnd();
			for (let row = top + 1; copied.length < authorizationUrl.length && row < screen.length; row++) {
				copied += screen[row]!.trimEnd();
			}
			expect(copied).toBe(authorizationUrl);
		} finally {
			term.dispose();
		}
	});

	it("keeps the wrapped URL whole or drops it entirely when the dialog is height-capped", async () => {
		const providers = spyOn(oauth, "getOAuthProviders").mockReturnValue([
			{
				id: "kimi-code-global",
				name: "Kimi Code (Global)",
				available: true,
				loginGroup: { title: "Kimi", label: "Choose", order: 1 },
			},
		]);
		const host = fakeHost();
		const url = `https://auth.kimi.com/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcallback&state=${"d".repeat(160)}`;
		const login = spyOn(host.authStorage.oauth, "login").mockImplementation(async (_provider, callbacks) => {
			callbacks.onAuth({ url });
			await callbacks.onManualCodeInput!(callbacks.signal);
			return undefined;
		});
		// Eight rows still hold the box plus every wrapped URL row; six cannot, and must
		// show no URL at all rather than a truncated one a selection would copy.
		const budget = signal(8);
		const view = signInScene.mount({ ...sceneContext(host, undefined), maxLines: budget });
		const term = createTestTerminal(() => ({ layer: view.body }), {
			columns: 80,
			rows: 24,
			theme: loadThemeSync("dark"),
		});
		const focus = () => term.focus(view.focusTarget?.(term.surface.layer()[0]!) ?? null);
		try {
			focus();
			term.press("enter");
			focus();
			term.press("enter");
			await Promise.resolve();
			await Promise.resolve();

			const rowsOf = () =>
				cellGrid(term.rows())
					.filter(row => row[0]?.link === url)
					.map(row =>
						row
							.filter(cell => cell.link === url)
							.map(cell => cell.ch)
							.join(""),
					);
			const whole = rowsOf();
			expect(whole.length).toBeGreaterThan(1);
			expect(whole.map(text => text.trim()).join("")).toBe(url);

			budget.set(6);
			term.render();
			expect(rowsOf()).toEqual([]);
			expect(term.screen().join("\n")).not.toContain("auth.kimi.com");
		} finally {
			term.dispose();
			view.dispose?.();
			login.mockRestore();
			providers.mockRestore();
		}
	});

	it("keeps the setup code prompt and input visible when the wrapped URL cannot fit", async () => {
		const providers = spyOn(oauth, "getOAuthProviders").mockReturnValue([
			{ id: "openai-codex", name: "ChatGPT subscription", available: true },
		]);
		const host = fakeHost();
		const url = `https://accounts.example.com/authorize?state=${"a".repeat(280)}`;
		let submitted: string | undefined;
		const login = spyOn(host.authStorage.oauth, "login").mockImplementation(async (_provider, callbacks) => {
			callbacks.onAuth({ url });
			const answer = callbacks.onManualCodeInput!(callbacks.signal);
			callbacks.onProgress?.("Waiting for the callback");
			submitted = await answer;
			return undefined;
		});
		const budget = signal(6);
		const view = signInScene.mount({ ...sceneContext(host, undefined), maxLines: budget });
		const theme = loadThemeSync("dark");
		const term = createTestTerminal(() => ({ layer: view.body }), { columns: 48, rows: 24, theme });
		const focus = () => term.focus(view.focusTarget?.(term.surface.layer()[0]!) ?? null);
		try {
			focus();
			term.press("enter");
			focus();
			term.paste("example-code");

			const prompt = "Paste the address from your browser";
			const compact = term.screen().join("\n");
			expect(compact).toContain(prompt);
			expect(compact).toContain("> example-code");
			expect(compact).toContain(theme.symbols.box.bottomRight);
			expect(compact).not.toContain("https://accounts.example.com");

			budget.set(14);
			term.render();
			const expanded = term.screen();
			const firstLink = expanded.findIndex(row => row.startsWith("https://accounts.example.com"));
			expect(firstLink).toBeGreaterThan(0);
			expect(expanded.slice(firstLink).join("")).toBe(url);
			expect(expanded.join("\n")).toContain("> example-code");
			term.press("enter");
			await Promise.resolve();
			expect(submitted).toBe("example-code");
		} finally {
			term.dispose();
			view.dispose?.();
			login.mockRestore();
			providers.mockRestore();
		}
	});
});
