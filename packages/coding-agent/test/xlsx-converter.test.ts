import { describe, expect, it } from "bun:test";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { XlsxConverter } from "../src/markit/converters/xlsx";

const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

async function workbook(stringItems: string[], rows: string[]): Promise<Buffer> {
	const sst = stringItems.join("");
	const sheetRows = rows.map((cells, index) => `<row r="${index + 1}">${cells}</row>`).join("");
	const bytes = await encodeArchive("zip", [
		[
			"xl/workbook.xml",
			`<workbook xmlns="${NS}" xmlns:r="${REL_NS}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`,
		],
		[
			"xl/_rels/workbook.xml.rels",
			`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
		],
		["xl/sharedStrings.xml", `<sst xmlns="${NS}">${sst}</sst>`],
		["xl/worksheets/sheet1.xml", `<worksheet xmlns="${NS}"><sheetData>${sheetRows}</sheetData></worksheet>`],
	]);
	return Buffer.from(bytes);
}

describe("XlsxConverter", () => {
	it("keeps numeric-looking text cells verbatim (issue #16831)", async () => {
		const storedAsText = ["id", "12345678901234567890", "12345678901234567891", "00123"];
		const input = await workbook(
			storedAsText.map(text => `<si><t>${text}</t></si>`),
			[
				...storedAsText.map((_, i) => `<c t="s"><v>${i}</v></c>`),
				`<c t="inlineStr"><is><t>0x1A</t></is></c>`,
				`<c><v>42.5</v></c>`,
				`<c t="b"><v>1</v></c>`,
			],
		);

		const { markdown } = await new XlsxConverter().convert(input, { extension: ".xlsx" });

		expect(markdown).toBe(
			[
				"## Data",
				"",
				"| id |",
				"| --- |",
				...[...storedAsText.slice(1), "0x1A", "42.5", "TRUE"].map(cell => `| ${cell} |`),
			].join("\n"),
		);
	});

	it("keeps values under their own column when a row leaves out blank cells", async () => {
		const input = await workbook(
			[],
			[
				`<c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c><c r="AA1"><v>27</v></c>`,
				`<c r="A2"><v>10</v></c><c r="C2"><v>30</v></c><c><v>40</v></c>`,
				`<c r="AA3"><v>270</v></c>`,
				`<c r="XFD4"><v>5</v></c>`,
			],
		);
		const { markdown } = await new XlsxConverter().convert(input, { extension: ".xlsx" });
		expect(markdown).toBe(
			[
				"## Data",
				"",
				"| 1 | 2 | 3 |  | 27 |  |",
				"| --- | --- | --- | --- | --- | --- |",
				"| 10 |  | 30 | 40 |  |  |",
				"|  |  |  |  | 270 |  |",
				"|  |  |  |  |  | 5 |",
			].join("\n"),
		);
	});

	it("reads lowercase and absolute references, and keeps cells whose reference is malformed or repeated", async () => {
		const input = await workbook(
			[],
			[
				`<c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c><c r="D1"><v>4</v></c>`,
				`<c r="a2"><v>10</v></c><c r="$C$2"><v>30</v></c>`,
				`<c r="C3"><v>300</v></c><c r="A3"><v>100</v></c><c><v>400</v></c>`,
				`<c r="A4"><v>1000</v></c><c r="A4"><v>2000</v></c><c r="C?"><v>3000</v></c>`,
			],
		);
		const { markdown } = await new XlsxConverter().convert(input, { extension: ".xlsx" });
		expect(markdown).toBe(
			[
				"## Data",
				"",
				"| 1 | 2 | 3 | 4 |",
				"| --- | --- | --- | --- |",
				"| 10 |  | 30 |  |",
				"| 100 |  | 300 | 400 |",
				"| 1000 | 2000 | 3000 |  |",
			].join("\n"),
		);
	});

	it("never moves an addressed cell for one without an address, and omits columns that only hold formatting", async () => {
		const input = await workbook(
			[],
			[
				`<c r="A1"><v>1</v></c><c r="B1"><v>2</v></c>`,
				`<c r="A2"><v>10</v></c><c><v>99</v></c><c r="B2"><v>20</v></c>`,
				`<c r="A3"><v>100</v></c><c r="XFD3" s="1"/>`,
			],
		);
		const { markdown } = await new XlsxConverter().convert(input, { extension: ".xlsx" });
		expect(markdown).toBe(
			["## Data", "", "| 1 | 2 |  |", "| --- | --- | --- |", "| 10 | 20 | 99 |", "| 100 |  |  |"].join("\n"),
		);
	});

	it("labels values by column instead of padding a very sparse sheet", async () => {
		const name = (column: number): string =>
			column ? name(Math.floor((column - 1) / 26)) + String.fromCharCode(65 + ((column - 1) % 26)) : "";
		const input = await workbook(
			[],
			[
				`<c r="A1" t="inlineStr"><is><t>x | B: y</t></is></c><c r="C1" t="inlineStr"><is><t>two\nlines</t></is></c>`,
				...Array.from({ length: 1000 }, (_, i) => `<c r="${name(i + 1)}${i + 2}"><v>${i}</v></c>`),
			],
		);
		const { markdown } = await new XlsxConverter().convert(input, { extension: ".xlsx" });
		const lines = markdown.split("\n");
		expect(lines.slice(2, 6)).toEqual([
			"(mostly blank sheet: one line per row, each value quoted after its column)",
			'A: "x | B: y" | C: "two\\nlines"',
			'A: "0"',
			'B: "1"',
		]);
		expect(lines.at(-1)).toBe('ALL: "999"');
	});

	it("preserves spaces between rich text runs and pads shorter rows", async () => {
		const input = await workbook(
			['<si><r><t xml:space="preserve"> 001 </t></r><r><t>&amp; true</t></r></si>'],
			[
				`<c t="s"><v>0</v></c><c t="inlineStr"><is><r><t>part</t></r><r><t xml:space="preserve"> two </t></r></is></c>`,
				`<c t="b"><v>0</v></c>`,
			],
		);
		const { markdown } = await new XlsxConverter().convert(input, { extension: ".xlsx" });
		expect(markdown).toBe("## Data\n\n|  001 & true | part two  |\n| --- | --- |\n| FALSE |  |");
	});

	it("reads parts that bind the SpreadsheetML and relationship namespaces to other prefixes (issue #23567)", async () => {
		const bytes = await encodeArchive("zip", [
			[
				"xl/workbook.xml",
				`<x:workbook xmlns:x="${NS}" xmlns:rel="${REL_NS}"><x:sheets><x:sheet name="Demo" sheetId="1" rel:id="rId1"/></x:sheets></x:workbook>`,
			],
			[
				"xl/_rels/workbook.xml.rels",
				`<pr:Relationships xmlns:pr="http://schemas.openxmlformats.org/package/2006/relationships"><pr:Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/></pr:Relationships>`,
			],
			["xl/sharedStrings.xml", `<s:sst xmlns:s="${NS}"><s:si><s:t>shared</s:t></s:si></s:sst>`],
			[
				"xl/worksheets/sheet1.xml",
				// `row` declares a default namespace: its unprefixed descendants inherit it, prefixed ones keep `x:`.
				`<x:worksheet xmlns:x="${NS}"><x:sheetData><row xmlns="${NS}" r="1"><c t="inlineStr"><is><t>HELLO</t></is></c><x:c t="s"><x:v>0</x:v></x:c></row></x:sheetData></x:worksheet>`,
			],
		]);

		const { markdown } = await new XlsxConverter().convert(Buffer.from(bytes), { extension: ".xlsx" });

		expect(markdown).toBe("## Demo\n\n| HELLO | shared |\n| --- | --- |");
	});
});
