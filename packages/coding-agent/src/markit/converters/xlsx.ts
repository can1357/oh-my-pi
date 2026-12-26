// Adapted from markit-ai (MIT). See ../NOTICE.

import { ZipPackage } from "@oh-my-pi/pi-utils/ar";
import { type ConversionResult, type Converter, type StreamInfo, streamMatches } from "../types";
import {
	childElements,
	firstChild,
	type Namespaces,
	nodeText,
	OFFICE_RELATIONSHIPS_NS,
	readRelationships,
	readXmlPart,
} from "./xml";

const EXTENSIONS = [".xlsx"];
const MIMETYPES = ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"];
const NAMESPACES: Namespaces = new Map([
	["http://schemas.openxmlformats.org/spreadsheetml/2006/main", ""],
	[OFFICE_RELATIONSHIPS_NS, "r"],
]);

function stringItemText(item: Bun.XML.Node | undefined): string {
	const text = firstChild(item, "t");
	if (text) return nodeText(text);

	let result = "";
	for (const run of childElements(item, "r")) {
		result += nodeText(firstChild(run, "t"));
	}
	return result;
}

function cellValue(cell: Bun.XML.Node, shared: string[]): string {
	switch (cell.attributes.t) {
		case "s": {
			const index = firstChild(cell, "v");
			return index ? (shared[Number(nodeText(index))] ?? "") : "";
		}
		case "inlineStr":
			return stringItemText(firstChild(cell, "is"));
		case "b":
			return nodeText(firstChild(cell, "v")) === "1" ? "TRUE" : "FALSE";
		default:
			return nodeText(firstChild(cell, "v"));
	}
}

const CELL_REFERENCE = /^\$?([A-Z]{1,3})\$?\d+$/i;

/** Characters of blank cells a table may hold before a mostly blank sheet is listed by column name instead. */
const MAX_BLANK_PADDING = 16_384;

/** 1-based column of an A1-style cell reference; 0 when the optional reference is missing or malformed. */
function cellColumn(reference: string | undefined): number {
	const letters = reference && CELL_REFERENCE.exec(reference)?.[1];
	if (!letters) return 0;
	let column = 0;
	for (const letter of letters.toUpperCase()) column = column * 26 + letter.charCodeAt(0) - 64;
	return column;
}

function columnName(column: number): string {
	let name = "";
	for (let rest = column; rest > 0; rest = Math.floor((rest - 1) / 26)) {
		name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
	}
	return name;
}

export class XlsxConverter implements Converter {
	name = "xlsx";

	accepts(streamInfo: StreamInfo): boolean {
		return streamMatches(streamInfo, EXTENSIONS, MIMETYPES);
	}

	async convert(input: Buffer, _streamInfo: StreamInfo): Promise<ConversionResult> {
		const zip = await ZipPackage.open(input);
		const sst = await readXmlPart(zip, "xl/sharedStrings.xml", "sst", NAMESPACES);
		const shared = Array.from(childElements(sst, "si"), stringItemText);
		const workbook = await readXmlPart(zip, "xl/workbook.xml", "workbook", NAMESPACES);
		if (!workbook) throw new Error("Invalid XLSX: missing workbook.xml");
		const relationships = await readRelationships(zip, "xl/_rels/workbook.xml.rels");

		const sections: string[] = [];
		for (const sheet of childElements(firstChild(workbook, "sheets"), "sheet")) {
			const target = relationships.get(sheet.attributes["r:id"])?.target;
			if (!target) continue;
			const sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
			const worksheet = await readXmlPart(zip, sheetPath, "worksheet", NAMESPACES);
			const rows = childElements(firstChild(worksheet, "sheetData"), "row");

			// Files leave out blank cells, so a cell's reference gives its column, not its place in the row.
			// Only columns holding a value are printed: a stray cell in column XFD must not pad every row to 16,384.
			const tableRows: Map<number, string>[] = [];
			const usedColumns = new Set<number>();
			let valueCount = 0;
			let valueChars = 0;
			for (const row of rows) {
				const cells = Array.from(childElements(row, "c"), cell => ({
					cell,
					column: cellColumn(cell.attributes.r),
				}));
				const referenced = new Set(cells.map(({ column }) => column));
				const values = new Map<number, string>();
				let lastColumn = 0;
				for (const { cell, column: ownColumn } of cells) {
					let column = ownColumn;
					// No usable reference, or a repeated one: take the next column no other cell claims.
					if (!column || values.has(column)) {
						column = lastColumn + 1;
						while (referenced.has(column)) column++;
					}
					lastColumn = Math.max(lastColumn, column);
					const value = cellValue(cell, shared);
					values.set(column, value);
					if (!value) continue;
					usedColumns.add(column);
					valueCount++;
					valueChars += value.length + 3;
				}
				tableRows.push(values);
			}
			if (tableRows.length === 0) continue;

			const columns = [...usedColumns].sort((a, b) => a - b);
			const lines: string[] = [];
			const paddingChars = (tableRows.length * columns.length - valueCount) * 3;
			if (paddingChars > MAX_BLANK_PADDING && paddingChars > valueChars) {
				lines.push("(mostly blank sheet: one line per row, each value quoted after its column)");
				for (const row of tableRows) {
					const labeled: string[] = [];
					for (const [column, value] of row) {
						if (value) labeled.push(`${columnName(column)}: ${JSON.stringify(value)}`);
					}
					lines.push(labeled.join(" | "));
				}
				sections.push(`## ${sheet.attributes.name}`, lines.join("\n"));
				continue;
			}
			for (const row of tableRows) {
				lines.push(`| ${columns.map(column => row.get(column) ?? "").join(" | ")} |`);
				if (lines.length === 1) lines.push(`| ${columns.map(() => "---").join(" | ")} |`);
			}
			sections.push(`## ${sheet.attributes.name}`, lines.join("\n"));
		}
		return { markdown: sections.join("\n\n") };
	}
}
