import { describe, expect, test } from "bun:test";
import type { AxNode, DesktopRosterWindow } from "@oh-my-pi/pi-natives";
import {
	answerChromeDialog,
	type ChromeDialogSources,
	listChromeDialogs,
} from "@oh-my-pi/pi-coding-agent/tools/browser/chrome-dialogs";
import {
	type ChromeDialogKind,
	classifyChromeDialog,
	type PopupAx,
	popupContent,
} from "@oh-my-pi/pi-coding-agent/tools/browser/native-windows";

const BROWSER = 501;

function win(id: number, over: Partial<DesktopRosterWindow> = {}): DesktopRosterWindow {
	return {
		id: String(id),
		pid: BROWSER,
		app: "Google Chrome",
		title: "",
		x: 0,
		y: 25,
		width: 1200,
		height: 800,
		layer: 0,
		alpha: 1,
		listed: true,
		...over,
	};
}

function node(ref: string, role: string, over: Partial<AxNode> = {}): AxNode {
	return { ref, role, nativeRole: role, enabled: true, focused: false, childCount: 0, ...over };
}

const TAB_WINDOW = win(10);
const BUBBLE = win(38, { x: 120, y: 90, width: 320, height: 180 });
const DOWNLOAD_NODES = [
	node("w", "window", { title: "" }),
	node("t", "statictext", { value: "Recent download\u0007   history" }),
	node("k", "button", { title: "Keep" }),
	node("d", "button", { description: "Delete" }),
];

function sources(nodes: AxNode[], pressed: string[], granted = true): ChromeDialogSources {
	let roster = [BUBBLE, TAB_WINDOW];
	const ax: PopupAx = {
		granted,
		nodes: async id => (id === BUBBLE.id ? nodes : []),
		press: async ref => {
			pressed.push(ref);
			roster = [TAB_WINDOW];
		},
		escape: async () => {
			pressed.push("escape");
			roster = [TAB_WINDOW];
		},
	};
	return {
		platform: "darwin",
		roster: () => roster,
		tabs: () => [{ name: "main", window: { id: TAB_WINDOW.id, pid: BROWSER, front: true } }],
		withAx: use => use(ax),
	};
}

describe("chrome dialog kinds", () => {
	test.each([
		[
			{ text: "This site tried to download multiple files automatically", buttons: ["Allow", "Block"] },
			"multipleDownloads",
		],
		[{ title: "Save As", text: "Where: Downloads", buttons: ["New Folder", "Cancel", "Save"] }, "saveAs"],
		[{ text: "Save password?", buttons: ["Save", "Never"] }, "password"],
		[{ text: "Use a passkey for example.com", buttons: ["Cancel", "Continue"] }, "passkey"],
		[
			{ text: "example.com wants to know your location", buttons: ["Allow while visiting the site", "Never allow"] },
			"permission",
		],
		[{ text: "Recent download history", buttons: ["Show in Finder"] }, "download"],
		[{ text: "Translate this page?", buttons: ["Translate"] }, "other"],
	] as const)("reads %j as %s", (content, kind: ChromeDialogKind) => {
		expect(classifyChromeDialog(0, { title: "", page: false, ...content, buttons: [...content.buttons] })).toBe(kind);
	});

	test("takes a popup-menu-level window for a menu whatever it says, and an unreadable one for other", () => {
		expect(classifyChromeDialog(101, { title: "", text: "Download", buttons: [], page: false })).toBe("menu");
		expect(classifyChromeDialog(0, undefined)).toBe("other");
	});

	test("reads title, single-line text and labelled buttons from accessibility nodes", () => {
		expect(popupContent([node("w", "window", { title: "Downloads" }), ...DOWNLOAD_NODES.slice(1)])).toEqual({
			title: "Downloads",
			text: "Recent download history",
			buttons: ["Keep", "Delete"],
			page: false,
		});
	});
});

describe("browser.chromeDialogs and answerChromeDialog", () => {
	test("lists a bubble over an omp tab with its tab, kind, text and buttons", async () => {
		expect(await listChromeDialogs(sources(DOWNLOAD_NODES, []))).toEqual([
			{
				id: "38",
				tab: "main",
				kind: "download",
				title: "",
				text: "Recent download history",
				buttons: ["Keep", "Delete"],
				size: "320x180",
			},
		]);
	});

	test("presses the named button case-insensitively", async () => {
		const pressed: string[] = [];
		expect(await answerChromeDialog("38", "delete", sources(DOWNLOAD_NODES, pressed))).toEqual({
			id: "38",
			pressed: "Delete",
			closed: true,
		});
		expect(pressed).toEqual(["d"]);
	});

	test("lists the popup's buttons for a name it does not have, and dismisses on Escape", async () => {
		const pressed: string[] = [];
		await expect(answerChromeDialog("38", "Allow", sources(DOWNLOAD_NODES, pressed))).rejects.toThrow(
			'has no "Allow" button; its buttons: "Keep", "Delete"',
		);
		expect(pressed).toEqual([]);
		expect((await answerChromeDialog("38", "Cancel", sources(DOWNLOAD_NODES, pressed))).pressed).toBe("Escape");
		expect(pressed).toEqual(["escape"]);
	});

	test("says why it cannot read popups: another platform or no Accessibility permission", async () => {
		await expect(listChromeDialogs({ ...sources(DOWNLOAD_NODES, []), platform: "linux" })).rejects.toThrow(
			"needs macOS",
		);
		await expect(listChromeDialogs(sources(DOWNLOAD_NODES, [], false))).rejects.toThrow("Accessibility");
	});
});
