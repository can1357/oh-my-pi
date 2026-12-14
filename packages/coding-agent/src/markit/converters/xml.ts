import type { ZipPackage } from "@oh-my-pi/pi-utils/ar";

/** Read an XML package part using its declared encoding. Parse errors identify the offending member. */
export async function readXmlPart(zip: ZipPackage, path: string, rootName: string): Promise<Bun.XML.Node | undefined> {
	const bytes = await zip.readBytes(path);
	if (!bytes) return undefined;
	try {
		const root = Bun.XML.parse(bytes, { compact: false });
		return root.name === rootName ? root : undefined;
	} catch (error) {
		if (error instanceof SyntaxError) throw new SyntaxError(`${path}: ${error.message}`, { cause: error });
		throw error;
	}
}

function hasName(item: Bun.XML.Node["children"][number], name: string): item is Bun.XML.Node {
	return typeof item === "object" && "name" in item && item.name === name;
}

/** Direct children with this qualified name, in document order. */
export function* childElements(node: Bun.XML.Node | undefined, name: string): IterableIterator<Bun.XML.Node> {
	if (!node) return;
	for (const item of node.children) {
		if (hasName(item, name)) yield item;
	}
}

/** First direct child with this qualified name, if present. */
export function firstChild(node: Bun.XML.Node | undefined, name: string): Bun.XML.Node | undefined {
	if (!node) return undefined;
	for (const item of node.children) {
		if (hasName(item, name)) return item;
	}
	return undefined;
}

/** An element's own text, preserving whitespace, leading zeros and CDATA. */
export function nodeText(node: Bun.XML.Node | undefined): string {
	if (!node) return "";
	let text = "";
	for (const item of node.children) {
		if (typeof item === "string") text += item;
	}
	return text;
}

/** Resolve Office relationship IDs to their stored targets; callers interpret targets relative to the owning part. */
export async function readRelationships(zip: ZipPackage, path: string): Promise<Map<string, string>> {
	const relationships = await readXmlPart(zip, path, "Relationships");
	const targets = new Map<string, string>();
	for (const { attributes } of childElements(relationships, "Relationship")) {
		if (attributes.Id && attributes.Target) targets.set(attributes.Id, attributes.Target);
	}
	return targets;
}
