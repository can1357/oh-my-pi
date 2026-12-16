import { afterEach, describe, expect, test } from "bun:test";
import * as vm from "node:vm";
import { Element, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { Marked } from "@oh-my-pi/pi-utils/marked";

const [templateHtml, shellHtml, templateJs] = await Promise.all([
	Bun.file(new URL("../src/export/html/template.html.txt", import.meta.url)).text(),
	Bun.file(new URL("../src/export/html/shell.html", import.meta.url)).text(),
	Bun.file(new URL("../src/export/html/template.js", import.meta.url)).text(),
]);

const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

afterEach(() => {
	if (originalScrollIntoView) {
		Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollIntoView);
	} else {
		Reflect.deleteProperty(Element.prototype, "scrollIntoView");
	}
});

function bootViewer(initialMobile: boolean) {
	const { document, window } = parseHTML(templateHtml.replace("</body>", `${shellHtml}</body>`));
	Object.defineProperty(Element.prototype, "scrollIntoView", {
		value() {},
		configurable: true,
	});
	let mobile = initialMobile;
	const sessionData = document.getElementById("session-data");
	if (!sessionData) throw new Error("Export template is missing session data");
	sessionData.textContent = Buffer.from(
		JSON.stringify({
			header: {
				type: "session",
				version: 3,
				id: "mobile-a11y-test",
				timestamp: "2026-01-01T00:00:00.000Z",
				cwd: "/tmp",
			},
			entries: [
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2026-01-01T00:00:01.000Z",
					message: { role: "user", content: "Hello" },
				},
			],
			leafId: "u1",
		}),
	).toBase64();

	Object.defineProperty(window, "location", {
		value: new URL("https://example.test/export.html"),
		configurable: true,
	});
	Object.defineProperty(window, "matchMedia", {
		value: (query: string) => ({
			matches: query === "(max-width: 900px)" ? mobile : false,
			addEventListener() {},
			removeEventListener() {},
		}),
		configurable: true,
	});
	const themeSelect = document.getElementById("theme-select");
	if (themeSelect) {
		let themeValue = "auto";
		Object.defineProperty(themeSelect, "value", {
			get: () => themeValue,
			set: next => {
				themeValue = String(next);
			},
			configurable: true,
		});
	}

	const context = vm.createContext({
		window,
		document,
		ompMarkdown: { Marked },
		ompCompactionEntryLabel: () => null,
		hljs: {
			getLanguage: () => false,
			highlight: () => ({ value: "" }),
			highlightAuto: () => ({ value: "" }),
		},
		URL,
		URLSearchParams,
		TextDecoder,
		Uint8Array,
		atob,
		navigator: { clipboard: null },
		localStorage: { getItem: () => null, setItem() {} },
		setTimeout: (callback: () => void, delay = 0) => {
			if (delay === 0) callback();
			return 0;
		},
		clearTimeout() {},
		requestAnimationFrame: (callback: () => void) => {
			callback();
			return 0;
		},
		getComputedStyle: () => ({
			getPropertyValue: () => "",
			display: "block",
			visibility: "visible",
		}),
		console,
	});

	vm.runInContext(templateJs, context);
	return {
		document,
		window,
		setMobile(next: boolean) {
			mobile = next;
			window.dispatchEvent(new window.Event("resize"));
		},
	};
}

describe("HTML export mobile sidebar inert state", () => {
	test("marks closed mobile sidebar inert at startup, clears on open, and restores on close", () => {
		const { document } = bootViewer(true);
		const sidebar = document.getElementById("sidebar")!;
		const workspace = document.getElementById("workspace")!;
		const hamburger = document.getElementById("hamburger")!;
		const closeBtn = document.getElementById("sidebar-close")!;

		expect(sidebar.hasAttribute("inert")).toBe(true);
		expect(workspace.hasAttribute("inert")).toBe(false);

		hamburger.click();
		expect(sidebar.classList.contains("open")).toBe(true);
		expect(sidebar.getAttribute("role")).toBe("dialog");
		expect(sidebar.getAttribute("aria-modal")).toBe("true");
		expect(sidebar.hasAttribute("inert")).toBe(false);
		expect(workspace.hasAttribute("inert")).toBe(true);

		closeBtn.click();
		expect(sidebar.classList.contains("open")).toBe(false);
		expect(sidebar.getAttribute("role")).toBeNull();
		expect(sidebar.getAttribute("aria-modal")).toBeNull();
		expect(sidebar.hasAttribute("inert")).toBe(true);
		expect(workspace.hasAttribute("inert")).toBe(false);
	});

	test("keeps desktop sidebar interactive and toggles inert across viewport resizes", () => {
		const { document, setMobile } = bootViewer(false);
		const sidebar = document.getElementById("sidebar")!;

		expect(sidebar.hasAttribute("inert")).toBe(false);

		setMobile(true);
		expect(sidebar.hasAttribute("inert")).toBe(true);

		setMobile(false);
		expect(sidebar.hasAttribute("inert")).toBe(false);
	});
});
