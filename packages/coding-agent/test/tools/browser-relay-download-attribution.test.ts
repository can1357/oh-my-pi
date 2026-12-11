import { expect, it } from "bun:test";
import {
	CLOSED_TAB_MEMORY_MS,
	DOWNLOAD_ARM_GRACE_MS,
	DownloadAttributor,
} from "@oh-my-pi/pi-coding-agent/tools/browser/relay/download-attribution";

const download = (referrer: string, url = "https://files.example/export.csv") => ({ url, finalUrl: url, referrer });
const drivesAll = () => true;

it("gives a reported download to its tab, or to the driven tab that opened it, and never to an undriven one", () => {
	const owners = new DownloadAttributor(() => 0);
	owners.tabChanged("a:1", "https://bank.example/", undefined);
	owners.tabChanged("a:2", "about:blank", "a:1");
	owners.tabChanged("a:3", "https://mail.example/", undefined);
	const driven = (tabKey: string) => tabKey === "a:1";
	expect(owners.attribute(download(""), "a:1", driven)).toEqual({ kind: "tab", tabKey: "a:1" });
	// A popup omp does not drive reports its own download: it is its opener's.
	expect(owners.attribute(download(""), "a:2", driven)).toEqual({ kind: "tab", tabKey: "a:1" });
	expect(owners.attribute(download(""), "a:3", driven)).toMatchObject({ kind: "none" });
});

it("gives an unreported download only to an armed tab whose site, frames or popups it comes from", () => {
	let now = 0;
	const owners = new DownloadAttributor(() => now);
	owners.tabChanged("a:1", "https://bank.example/accounts", undefined);
	owners.tabChanged("a:2", "https://mail.example/inbox", undefined);
	owners.tabChanged("a:3", "https://viewer.bankcdn.example/doc", "a:1");
	owners.arm("a:1", 1, true, ["https://bank.example/accounts", "https://frames.bank.example/widget"]);
	owners.arm("a:2", 2, true, []);
	expect(owners.attribute(download("https://bank.example/accounts"), undefined, drivesAll)).toEqual({
		kind: "tab",
		tabKey: "a:1",
	});
	// From a frame of the tab, and from a popup it opened.
	expect(owners.attribute(download("https://frames.bank.example/widget"), undefined, drivesAll)).toMatchObject({
		tabKey: "a:1",
	});
	expect(owners.attribute(download("https://viewer.bankcdn.example/doc"), undefined, drivesAll)).toMatchObject({
		tabKey: "a:1",
	});
	// A blob from the tab's own page carries the page's origin.
	expect(owners.attribute(download("", "blob:https://mail.example/0b3c1e4a"), undefined, drivesAll)).toMatchObject({
		tabKey: "a:2",
	});
	// Nobody's site, or an opaque one.
	expect(owners.attribute(download("https://elsewhere.example/"), undefined, drivesAll)).toMatchObject({
		kind: "none",
	});
	expect(owners.attribute(download("", "data:text/csv,a"), undefined, drivesAll)).toMatchObject({ kind: "none" });
	// An unarmed tab takes no guess, once its grace after the last wait or run is over.
	owners.arm("a:1", 1, false, []);
	now += DOWNLOAD_ARM_GRACE_MS - 1;
	expect(owners.attribute(download("https://bank.example/"), undefined, drivesAll)).toMatchObject({ tabKey: "a:1" });
	now += 2;
	expect(owners.attribute(download("https://bank.example/"), undefined, drivesAll)).toMatchObject({ kind: "none" });
});

it("gives a download that fits several armed tabs to none of them", () => {
	const owners = new DownloadAttributor(() => 0);
	owners.tabChanged("a:1", "https://bank.example/a", undefined);
	owners.tabChanged("a:2", "https://bank.example/b", undefined);
	owners.arm("a:1", 1, true, []);
	owners.arm("a:2", 2, true, []);
	expect(owners.attribute(download("https://bank.example/a"), undefined, drivesAll)).toEqual({
		kind: "ambiguous",
		tabKeys: ["a:1", "a:2"],
	});
	// A tab omp stopped driving is no candidate.
	expect(owners.attribute(download("https://bank.example/a"), undefined, tabKey => tabKey === "a:2")).toEqual({
		kind: "tab",
		tabKey: "a:2",
	});
});

it("links a download through a popup Chrome closed, until the closed tab is forgotten", () => {
	let now = 0;
	const owners = new DownloadAttributor(() => now);
	owners.tabChanged("a:1", "https://bank.example/", undefined);
	owners.tabChanged("a:2", "https://statements.example/pdf", "a:1");
	owners.arm("a:1", 1, true, []);
	owners.tabClosed("a:2");
	expect(owners.created("a:item-1", download("https://statements.example/pdf"), undefined, drivesAll)).toMatchObject({
		tabKey: "a:1",
	});
	expect(owners.owner("a:item-1")).toMatchObject({ tabKey: "a:1" });
	now += CLOSED_TAB_MEMORY_MS + 1;
	expect(owners.created("a:item-2", download("https://statements.example/pdf"), undefined, drivesAll)).toMatchObject({
		kind: "none",
	});
});

it("disarms a tab whose relay connection went away", () => {
	let now = 0;
	const owners = new DownloadAttributor(() => now);
	owners.tabChanged("a:1", "https://bank.example/", undefined);
	owners.arm("a:1", 1, true, []);
	owners.release(1);
	now += DOWNLOAD_ARM_GRACE_MS;
	expect(owners.armedTabs()).toEqual([]);
});
