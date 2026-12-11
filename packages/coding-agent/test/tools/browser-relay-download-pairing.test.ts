import { expect, it } from "bun:test";
import { DOWNLOAD_PAIRING_MS, DownloadPairing } from "../../../browser-relay/extension/download-pairing";

const URL = "https://example.com/r.csv";

it("names the tab whose page reported each of Chrome's items of a URL, in order", () => {
	const pairing = new DownloadPairing(() => 0);
	pairing.report("a", 1, URL);
	expect(pairing.created(URL)).toBe(1);
	pairing.report("b", 2, URL);
	expect(pairing.created("https://example.com/other.csv")).toBeUndefined();
	expect(pairing.created(URL)).toBe(2);
	// Every report pairs once.
	expect(pairing.created(URL)).toBeUndefined();
	// A burst of reports before any of Chrome's items still pairs in order.
	for (let i = 0; i < 50; i++) pairing.report(`g${i}`, i, URL);
	const tabs = Array.from({ length: 50 }, () => pairing.created(URL));
	expect([tabs[0], tabs[49]]).toEqual([0, 49]);
});

it("pairs a download a frame's second session reported again only once", () => {
	const pairing = new DownloadPairing(() => 0);
	pairing.report("a", 1, URL);
	pairing.report("a", 1, URL);
	expect(pairing.created(URL)).toBe(1);
	expect(pairing.created(URL)).toBeUndefined();
});

it("lets a report Chrome never made an item for expire instead of naming the tab of a later download", () => {
	let now = 0;
	const pairing = new DownloadPairing(() => now);
	pairing.report("refused", 1, URL);
	now += DOWNLOAD_PAIRING_MS + 1;
	pairing.report("retry", 2, URL);
	expect(pairing.created(URL)).toBe(2);
	expect(pairing.created(URL)).toBeUndefined();
});
