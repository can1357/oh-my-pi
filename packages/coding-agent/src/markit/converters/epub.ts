// Adapted from markit-ai (MIT). See ../NOTICE.

import { renderHtml } from "@oh-my-pi/pi-natives";
import { ZipPackage } from "@oh-my-pi/pi-utils/ar";
import { type ConversionResult, type Converter, type StreamInfo, streamMatches } from "../types";
import { childElements, firstChild, type Namespaces, nodeText, readXmlPart } from "./xml";

const EXTENSIONS = [".epub"];
const MIMETYPES = ["application/epub", "application/epub+zip", "application/x-epub+zip"];
const CONTAINER_NAMESPACES: Namespaces = new Map([["urn:oasis:names:tc:opendocument:xmlns:container", ""]]);
const PACKAGE_NAMESPACES: Namespaces = new Map([
	["http://www.idpf.org/2007/opf", ""],
	["http://purl.org/dc/elements/1.1/", "dc"],
]);

/** Convert EPUB package metadata and spine documents to Markdown in reading order. */
export class EpubConverter implements Converter {
	name = "epub";

	accepts(streamInfo: StreamInfo): boolean {
		return streamMatches(streamInfo, EXTENSIONS, MIMETYPES);
	}

	async convert(input: Buffer, _streamInfo: StreamInfo): Promise<ConversionResult> {
		const zip = await ZipPackage.open(input);
		const container = await readXmlPart(zip, "META-INF/container.xml", "container", CONTAINER_NAMESPACES);
		if (!container) throw new Error("Invalid EPUB: missing container.xml");
		const opfPath = firstChild(firstChild(container, "rootfiles"), "rootfile")?.attributes["full-path"];
		if (!opfPath) throw new Error("Invalid EPUB: missing rootfile path");

		const opf = await readXmlPart(zip, opfPath, "package", PACKAGE_NAMESPACES);
		if (!opf) throw new Error("Invalid EPUB: missing content.opf");
		const meta = firstChild(opf, "metadata");
		const authors: string[] = [];
		for (const creator of childElements(meta, "dc:creator")) {
			const author = nodeText(creator).trim();
			if (author) authors.push(author);
		}
		const title = nodeText(firstChild(meta, "dc:title")).trim();
		const metadata: Record<string, string> = {
			Title: title,
			Authors: authors.join(", "),
			Language: nodeText(firstChild(meta, "dc:language")).trim(),
			Publisher: nodeText(firstChild(meta, "dc:publisher")).trim(),
			Date: nodeText(firstChild(meta, "dc:date")).trim(),
			Description: nodeText(firstChild(meta, "dc:description")).trim(),
		};

		const manifest = new Map<string, string>();
		for (const { attributes } of childElements(firstChild(opf, "manifest"), "item")) {
			if (attributes.id && attributes.href) manifest.set(attributes.id, attributes.href);
		}
		const basePath = opfPath.slice(0, opfPath.lastIndexOf("/") + 1);
		const sections: string[] = [];
		// Add metadata header
		const metaLines: string[] = [];
		for (const key in metadata) {
			if (metadata[key]) metaLines.push(`**${key}:** ${metadata[key]}`);
		}
		if (metaLines.length > 0) sections.push(metaLines.join("\n"));
		// Convert spine files
		for (const { attributes } of childElements(firstChild(opf, "spine"), "itemref")) {
			const href = manifest.get(attributes.idref);
			if (!href) continue;
			const filePath = basePath + href;
			const html = await zip.readText(filePath);
			if (!html) continue;
			// Strip script/style, convert to markdown
			const cleaned = html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "");
			const md = (await renderHtml(cleaned, { mode: "full" })).trim();
			if (md) sections.push(md);
		}
		return {
			markdown: sections.join("\n\n").trim(),
			title: title || undefined,
		};
	}
}
