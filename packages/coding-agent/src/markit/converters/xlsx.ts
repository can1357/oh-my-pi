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

			const tableRows: string[][] = [];
			let maxCols = 0;
			for (const row of rows) {
				const values: string[] = [];
				for (const cell of childElements(row, "c")) {
					values.push(cellValue(cell, shared));
				}
				maxCols = Math.max(maxCols, values.length);
				tableRows.push(values);
			}
			if (tableRows.length === 0) continue;

			const lines: string[] = [];
			for (const row of tableRows) {
				while (row.length < maxCols) row.push("");
				lines.push(`| ${row.join(" | ")} |`);
				if (lines.length === 1) lines.push(`| ${row.map(() => "---").join(" | ")} |`);
			}
			sections.push(`## ${sheet.attributes.name}`, lines.join("\n"));
		}
		return { markdown: sections.join("\n\n") };
	}
}
