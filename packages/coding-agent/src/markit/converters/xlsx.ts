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

/** 1-based column of an A1-style cell reference; 0 when the optional reference is missing. */
function cellColumn(reference: string | undefined): number {
	let column = 0;
	for (let i = 0; reference && i < reference.length; i++) {
		const letter = reference.charCodeAt(i) - 64;
		if (letter < 1 || letter > 26) break;
		column = column * 26 + letter;
	}
	return column;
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
			const target = relationships.get(sheet.attributes["r:id"]);
			if (!target) continue;
			const sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
			const worksheet = await readXmlPart(zip, sheetPath, "worksheet", NAMESPACES);
			const rows = childElements(firstChild(worksheet, "sheetData"), "row");

			// Files leave out blank cells, so a cell's reference gives its column, not its place in the row.
			// Only columns some row uses are printed: one stray cell in column XFD must not pad every row to 16,384.
			const tableRows: Map<number, string>[] = [];
			const usedColumns = new Set<number>();
			for (const row of rows) {
				const values = new Map<number, string>();
				let column = 0;
				for (const cell of childElements(row, "c")) {
					column = cellColumn(cell.attributes.r) || column + 1;
					values.set(column, cellValue(cell, shared));
					usedColumns.add(column);
				}
				tableRows.push(values);
			}
			if (tableRows.length === 0) continue;

			const columns = [...usedColumns].sort((a, b) => a - b);
			const lines: string[] = [];
			for (const row of tableRows) {
				lines.push(`| ${columns.map(column => row.get(column) ?? "").join(" | ")} |`);
				if (lines.length === 1) lines.push(`| ${columns.map(() => "---").join(" | ")} |`);
			}
			sections.push(`## ${sheet.attributes.name}`, lines.join("\n"));
		}
		return { markdown: sections.join("\n\n") };
	}
}
