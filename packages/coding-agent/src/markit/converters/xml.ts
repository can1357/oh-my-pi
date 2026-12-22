import type { ZipPackage } from "@oh-my-pi/pi-utils/ar";

/**
 * Namespace URI → the prefix a converter uses for it in lookups (`""` for unprefixed names).
 * {@link readXmlPart} rewrites element and attribute names bound to these URIs to that prefix, so
 * `<x:worksheet xmlns:x="…/spreadsheetml/2006/main">` is found as `worksheet`.
 */
export type Namespaces = ReadonlyMap<string, string>;

/** Office relationships namespace, written `r:` on relationship-ID attributes (`r:id`, `r:embed`). */
export const OFFICE_RELATIONSHIPS_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const PACKAGE_RELATIONSHIPS: Namespaces = new Map([
	["http://schemas.openxmlformats.org/package/2006/relationships", ""],
]);

/**
 * Read an XML package part using its declared encoding, with names bound to `namespaces` rewritten to
 * their canonical prefixes. Names in other or undeclared namespaces stay as written. Parse errors
 * identify the offending member.
 */
export async function readXmlPart(
	zip: ZipPackage,
	path: string,
	rootName: string,
	namespaces: Namespaces,
): Promise<Bun.XML.Node | undefined> {
	const bytes = await zip.readBytes(path);
	if (!bytes) return undefined;
	let root: Bun.XML.Node;
	try {
		root = Bun.XML.parse(bytes, { compact: false });
	} catch (error) {
		if (error instanceof SyntaxError) throw new SyntaxError(`${path}: ${error.message}`, { cause: error });
		throw error;
	}
	canonicalizeNames(root, namespaces);
	return root.name === rootName ? root : undefined;
}

/** Prefix → namespace URI bindings in scope; `""` is the default namespace. */
type Scope = ReadonlyMap<string, string>;

/** `name` with its prefix replaced by the canonical one for the namespace it is bound to in `scope`. */
function canonicalName(name: string, scope: Scope, namespaces: Namespaces, isElement: boolean): string {
	const colon = name.indexOf(":");
	// Unprefixed attributes are in no namespace; only unprefixed elements take the default one.
	if (colon < 0 && !isElement) return name;
	const prefix = colon < 0 ? "" : name.slice(0, colon);
	const uri = scope.get(prefix);
	const canonical = uri === undefined ? undefined : namespaces.get(uri);
	if (canonical === undefined || canonical === prefix) return name;
	const local = name.slice(colon + 1);
	return canonical ? `${canonical}:${local}` : local;
}

/** Rewrite every element and attribute name in the tree to its canonical prefix (iterative: no stack depth limit). */
function canonicalizeNames(root: Bun.XML.Node, namespaces: Namespaces): void {
	const pending: Array<[Bun.XML.Node, Scope]> = [[root, new Map()]];
	for (let next = pending.pop(); next; next = pending.pop()) {
		const [node, inherited] = next;
		let declared: Map<string, string> | undefined;
		let prefixed = false;
		for (const key in node.attributes) {
			if (key === "xmlns" || key.startsWith("xmlns:")) {
				declared ??= new Map(inherited);
				declared.set(key.slice(6), node.attributes[key]);
			} else if (key.includes(":")) {
				prefixed = true;
			}
		}
		const scope = declared ?? inherited;
		node.name = canonicalName(node.name, scope, namespaces, true);
		if (prefixed) {
			const attributes: Record<string, string> = {};
			for (const key in node.attributes) {
				const name = key.startsWith("xmlns") ? key : canonicalName(key, scope, namespaces, false);
				attributes[name] = node.attributes[key];
			}
			node.attributes = attributes;
		}
		for (const child of node.children) {
			if (typeof child === "object" && "name" in child) pending.push([child, scope]);
		}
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

export interface Relationship {
	/** Last segment of the relationship type URI (`slide`, `image`, `notesSlide`). */
	kind: string;
	/** Stored target; callers interpret it relative to the owning part. */
	target: string;
}

/** Read a part's Office relationships by ID. */
export async function readRelationships(zip: ZipPackage, path: string): Promise<Map<string, Relationship>> {
	const relationships = await readXmlPart(zip, path, "Relationships", PACKAGE_RELATIONSHIPS);
	const byId = new Map<string, Relationship>();
	for (const { attributes } of childElements(relationships, "Relationship")) {
		if (!attributes.Id || !attributes.Target) continue;
		const type = attributes.Type ?? "";
		byId.set(attributes.Id, { kind: type.slice(type.lastIndexOf("/") + 1), target: attributes.Target });
	}
	return byId;
}
