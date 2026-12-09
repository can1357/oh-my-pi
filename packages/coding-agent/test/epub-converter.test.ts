import { expect, test } from "bun:test";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { EpubConverter } from "../src/markit/converters/epub";

async function convertBook(title: string) {
	const bytes = await encodeArchive("zip", [
		["META-INF/container.xml", '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>'],
		[
			"OPS/book.opf",
			`<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>${title}</dc:title><dc:creator>Ada</dc:creator><dc:creator>Lin</dc:creator></metadata><manifest><item id="one" href="1.xhtml"/><item id="two" href="2.xhtml"/></manifest><spine><itemref idref="two"/><itemref idref="one"/></spine></package>`,
		],
		["OPS/1.xhtml", "<html><body><p>Appendix.</p></body></html>"],
		["OPS/2.xhtml", "<html><body><p>Introduction.</p></body></html>"],
	]);
	return new EpubConverter().convert(Buffer.from(bytes), { extension: ".epub" });
}

test("keeps a numeric-looking book title as text", async () => {
	expect((await convertBook("0007")).title).toBe("0007");
});

test("identifies malformed package XML instead of publishing a partial book", async () => {
	await expect(convertBook("<unclosed>")).rejects.toThrow(/OPS\/book\.opf/);
});

test("renders package metadata and follows spine order rather than manifest order", async () => {
	expect(await convertBook("Notes &amp; References")).toEqual({
		title: "Notes & References",
		markdown: "**Title:** Notes & References\n**Authors:** Ada, Lin\n\nIntroduction.\n\nAppendix.",
	});
});
