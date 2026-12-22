// Adapted from markit-ai (MIT). See ../NOTICE.
import * as path from "node:path";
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

const EXTENSIONS = [".pptx"];
const MIMETYPES = ["application/vnd.openxmlformats-officedocument.presentationml.presentation"];
const NAMESPACES: Namespaces = new Map([
	["http://schemas.openxmlformats.org/presentationml/2006/main", "p"],
	["http://schemas.openxmlformats.org/drawingml/2006/main", "a"],
	[OFFICE_RELATIONSHIPS_NS, "r"],
]);

function* runTexts(paragraph: Bun.XML.Node): Iterable<string> {
	for (const run of childElements(paragraph, "a:r")) {
		const text = firstChild(run, "a:t");
		if (text) yield nodeText(text);
	}
}

function shapeText(shape: Bun.XML.Node): string {
	const lines: string[] = [];
	for (const paragraph of childElements(firstChild(shape, "p:txBody"), "a:p")) {
		let line: string | undefined;
		for (const text of runTexts(paragraph)) line = (line ?? "") + text;
		if (line !== undefined) lines.push(line);
	}
	return lines.join("\n");
}

function tableText(frame: Bun.XML.Node): string {
	const data = firstChild(firstChild(frame, "a:graphic"), "a:graphicData");
	const lines: string[] = [];
	let columns = 0;
	for (const row of childElements(firstChild(data, "a:tbl"), "a:tr")) {
		const cells: string[] = [];
		for (const cell of childElements(row, "a:tc")) {
			const runs: string[] = [];
			for (const paragraph of childElements(firstChild(cell, "a:txBody"), "a:p")) {
				for (const text of runTexts(paragraph)) runs.push(text);
			}
			cells.push(runs.join(" "));
		}
		while (cells.length < columns) cells.push("");
		lines.push(`| ${cells.join(" | ")} |`);
		if (lines.length === 1) {
			columns = cells.length;
			lines.push(`| ${cells.map(() => "---").join(" | ")} |`);
		}
	}
	return lines.join("\n");
}

function shapeTree(root: Bun.XML.Node | undefined): Bun.XML.Node | undefined {
	return firstChild(firstChild(root, "p:cSld"), "p:spTree");
}

function partTarget(directory: string, target: string): string {
	return path.posix.resolve("/", directory, target).slice(1);
}

export class PptxConverter implements Converter {
	name = "pptx";

	accepts(streamInfo: StreamInfo): boolean {
		return streamMatches(streamInfo, EXTENSIONS, MIMETYPES);
	}

	async convert(input: Buffer, streamInfo: StreamInfo): Promise<ConversionResult> {
		const zip = await ZipPackage.open(input);
		if (!zip.members.has("ppt/presentation.xml")) throw new Error("Invalid PPTX: missing presentation.xml");
		const presentation = await readXmlPart(zip, "ppt/presentation.xml", "p:presentation", NAMESPACES);
		const relationships = await readRelationships(zip, "ppt/_rels/presentation.xml.rels");
		const slidePaths: string[] = [];
		for (const id of childElements(firstChild(presentation, "p:sldIdLst"), "p:sldId")) {
			const target = relationships.get(id.attributes["r:id"])?.target;
			if (target) slidePaths.push(partTarget("ppt", target));
		}
		if (!slidePaths.length) {
			for (const member of zip.members) {
				if (/^ppt\/slides\/slide\d+\.xml$/.test(member)) slidePaths.push(member);
			}
			const prefix = "ppt/slides/slide".length;
			slidePaths.sort((a, b) => parseInt(a.slice(prefix), 10) - parseInt(b.slice(prefix), 10));
		}

		const sections: string[] = [];
		let imageCount = 0;
		for (const [i, slidePath] of slidePaths.entries()) {
			const tree = shapeTree(await readXmlPart(zip, slidePath, "p:sld", NAMESPACES));
			if (!tree) continue;
			const directory = path.posix.dirname(slidePath);
			const slideRels = await readRelationships(zip, `${directory}/_rels/${path.posix.basename(slidePath)}.rels`);
			const slideLines = [`<!-- Slide ${i + 1} -->`];
			for (const shape of childElements(tree, "p:sp")) {
				const text = shapeText(shape);
				if (text) slideLines.push(slideLines.length === 1 ? `# ${text}` : text);
			}
			for (const picture of childElements(tree, "p:pic")) {
				const blip = firstChild(firstChild(picture, "p:blipFill"), "a:blip");
				const embed = blip?.attributes["r:embed"];
				const target = embed && slideRels.get(embed)?.target;
				if (!target) continue;
				const imagePath = partTarget(directory, target);
				if (!zip.members.has(imagePath)) continue;
				imageCount++;
				const name =
					firstChild(firstChild(picture, "p:nvSpPr"), "p:cNvPr")?.attributes.name ||
					firstChild(firstChild(picture, "p:nvPicPr"), "p:cNvPr")?.attributes.name ||
					`image_${imageCount}`;
				if (streamInfo.imageDir) {
					try {
						const ext = imagePath.split(".").pop() || "png";
						const filepath = path.join(streamInfo.imageDir, `slide${i + 1}_${imageCount}.${ext}`);
						const buf = await zip.readBytes(imagePath);
						if (!buf) throw new Error(`Missing image ${imagePath}`);
						await Bun.write(filepath, buf);
						slideLines.push(`![${name}](${filepath})`);
						continue;
					} catch {
						// Keep the image reference even when extraction fails.
					}
				}
				slideLines.push(`<!-- image: ${name} (slide ${i + 1}) -->`);
			}
			for (const frame of childElements(tree, "p:graphicFrame")) {
				const table = tableText(frame);
				if (table) slideLines.push(table);
			}
			// Notes parts are numbered on their own: slide 5's notes can be notesSlide1.xml.
			const notesTarget = [...slideRels.values()].find(({ kind }) => kind === "notesSlide")?.target;
			const notesTree = notesTarget
				? shapeTree(await readXmlPart(zip, partTarget(directory, notesTarget), "p:notes", NAMESPACES))
				: undefined;
			const notes: string[] = [];
			for (const shape of childElements(notesTree, "p:sp")) {
				const props = firstChild(firstChild(shape, "p:nvSpPr"), "p:nvPr");
				if (firstChild(props, "p:ph")?.attributes.type === "sldImg") continue;
				const text = shapeText(shape);
				if (text) notes.push(text);
			}
			if (notes.length) slideLines.push("\n### Notes:", notes.join("\n"));
			sections.push(slideLines.join("\n"));
		}
		return { markdown: sections.join("\n\n") };
	}
}
