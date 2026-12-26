import type { DesktopRosterWindow } from "@oh-my-pi/pi-natives";
import { desktopWindowRoster } from "@oh-my-pi/pi-natives/desktop";
import { ToolError } from "../tool-errors";
import {
	type ChromeDialogKind,
	chromePopups,
	classifyChromeDialog,
	type PopupAx,
	type PopupContent,
	type PopupTab,
	popupContent,
	windowSize,
	withPopupAx,
} from "./native-windows";
import { popupTabs } from "./tab-supervisor";

/** Button names that dismiss a popup by Escape when it has no button of that name. */
const DISMISS: Record<string, true> = { escape: true, esc: true, close: true, dismiss: true, cancel: true };
/** How long an answer watches for its popup to close. */
const CLOSE_WAIT_MS = 600;
const CLOSE_POLL_MS = 50;

/** One browser popup over omp's tabs, as `browser.chromeDialogs()` lists it. */
export interface ChromeDialog {
	/** The popup's window id, for `browser.answerChromeDialog`. */
	id: string;
	/** The omp tab it is over, when one is. */
	tab?: string;
	kind: ChromeDialogKind;
	title: string;
	text: string;
	buttons: string[];
	/** `WxH` in screen points. */
	size: string;
}

/** What `browser.answerChromeDialog` did: the button it pressed (or `Escape`) and whether the popup closed. */
export interface ChromeDialogAnswer {
	id: string;
	pressed: string;
	closed: boolean;
}

/** Where Chrome's popups are read from; tests inject their own. */
export interface ChromeDialogSources {
	platform: string;
	roster(): DesktopRosterWindow[];
	tabs(): PopupTab[];
	withAx<T>(use: (ax: PopupAx) => Promise<T>): Promise<T>;
}

const nativeSources: ChromeDialogSources = {
	platform: process.platform,
	roster: desktopWindowRoster,
	tabs: popupTabs,
	withAx: withPopupAx,
};

/** The browser popups on screen over omp's tabs, with what macOS accessibility reads of them. */
export async function listChromeDialogs(sources: ChromeDialogSources = nativeSources): Promise<ChromeDialog[]> {
	return await withAccessibility(sources, "browser.chromeDialogs()", ax => readDialogs(ax, sources));
}

/**
 * Presses the button named `button` (case-insensitive) in popup `id`; a dismissal name (`Escape`, `Close`, `Cancel`)
 * the popup has no button for presses Escape in it. Throws, listing the popup's buttons, for any other name.
 */
export async function answerChromeDialog(
	id: string,
	button: string,
	sources: ChromeDialogSources = nativeSources,
): Promise<ChromeDialogAnswer> {
	return await withAccessibility(sources, "browser.answerChromeDialog()", async ax => {
		const dialogs = await readDialogs(ax, sources);
		const dialog = dialogs.find(entry => entry.id === id);
		if (!dialog) {
			const open = dialogs.map(entry => `${entry.id} (${entry.kind})`).join(", ");
			throw new ToolError(
				`No browser popup ${id} is open over omp's tabs${open ? `; open: ${open}` : ""}. browser.chromeDialogs() lists them.`,
			);
		}
		const wanted = buttonKey(button);
		const match = (await ax.nodes(id)).find(
			node => node.role === "button" && buttonKey(node.title || node.description || "") === wanted,
		);
		let pressed: string;
		if (match) {
			await ax.press(match.ref);
			pressed = (match.title || match.description || button).trim();
		} else if (Object.hasOwn(DISMISS, wanted)) {
			await ax.escape(id);
			pressed = "Escape";
		} else {
			const buttons = dialog.buttons.map(label => JSON.stringify(label)).join(", ");
			throw new ToolError(
				`Browser popup ${id} (${dialog.kind}${dialog.title ? `, ${JSON.stringify(dialog.title)}` : ""}) has no ${JSON.stringify(button)} button; its buttons: ${buttons || "none"}. Pass "Escape" to dismiss it.`,
			);
		}
		return { id, pressed, closed: await closes(sources, id) };
	});
}

/** Runs `use` with accessibility, or says why it cannot: not macOS, or no Accessibility permission. */
async function withAccessibility<T>(
	sources: ChromeDialogSources,
	helper: string,
	use: (ax: PopupAx) => Promise<T>,
): Promise<T> {
	if (sources.platform !== "darwin") {
		throw new ToolError(
			`${helper} needs macOS: it reads the browser's popups through the macOS window server and Accessibility.`,
		);
	}
	return await sources.withAx(async ax => {
		if (!ax.granted) {
			throw new ToolError(
				`${helper} reads the browser's popups through macOS Accessibility, which this omp process is not allowed: grant its terminal (or omp) access in System Settings › Privacy & Security › Accessibility.`,
			);
		}
		return await use(ax);
	});
}

async function readDialogs(ax: PopupAx, sources: ChromeDialogSources): Promise<ChromeDialog[]> {
	const dialogs: ChromeDialog[] = [];
	for (const { window, tab } of chromePopups(sources.roster(), sources.tabs())) {
		let content: PopupContent | undefined;
		// Accessibility resolves only windows the window list reports; a popup menu stays unread.
		if (window.listed) content = await ax.nodes(window.id).then(popupContent, () => undefined);
		if (content?.page) continue;
		dialogs.push({
			id: window.id,
			...(tab === undefined ? {} : { tab }),
			kind: classifyChromeDialog(window.layer, content),
			title: content?.title ?? "",
			text: content?.text ?? "",
			buttons: content?.buttons ?? [],
			size: windowSize(window),
		});
	}
	return dialogs;
}

/** A button name as answers match it: case, spacing and a trailing ellipsis ignored. */
function buttonKey(label: string): string {
	return label
		.replace(/(…|\.\.\.)$/, "")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

/** Whether window `id` leaves the screen within {@link CLOSE_WAIT_MS}. */
async function closes(sources: ChromeDialogSources, id: string): Promise<boolean> {
	const deadline = Date.now() + CLOSE_WAIT_MS;
	for (;;) {
		if (!sources.roster().some(window => window.id === id)) return true;
		if (Date.now() >= deadline) return false;
		await Bun.sleep(CLOSE_POLL_MS);
	}
}
