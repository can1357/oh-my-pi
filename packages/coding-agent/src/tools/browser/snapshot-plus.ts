import { type ActNode, lineIndent, nestIndentedLines } from "../act/candidates";

/** Roles a user operates directly; the snapshot's `interactive` filter keeps these and the path to them. */
export const INTERACTIVE_ROLES: Readonly<Record<string, true>> = Object.fromEntries(
	"button link textbox combobox listbox checkbox radio tab menuitem menuitemcheckbox menuitemradio slider switch option spinbutton searchbox"
		.split(" ")
		.map(role => [role, true]),
);

/** Unnamed wrappers `compact` may drop when they hold no interactive descendants. */
const EMPTY_STRUCTURAL_ROLES = new Set(["generic", "none", "group"]);

/** Snapshot post-processing switches independent of Playwright's renderer. */
export interface SnapshotPostProcessOptions {
	/** Keep interactive nodes and the structural path leading to them. */
	interactive?: boolean;
	/** Remove unnamed structural wrappers that do not contain interactive controls. */
	compact?: boolean;
	/** Append resolved link destinations to link entries. */
	urls?: boolean;
}

/** A resolved link destination keyed by its ARIA snapshot ref. */
export type AriaHrefMap = Readonly<Record<string, string>>;

/** A revisioned ARIA snapshot result returned when diff mode is enabled. */
export type AriaSnapshotDiffResult =
	| { status: "full"; revision: number; snapshot: string }
	| { status: "unchanged"; revision: number }
	| { status: "delta"; revision: number; baseRevision: number; delta: string };

/** One retained baseline for a particular selector and option set. */
export interface AriaSnapshotBaseline {
	url: string;
	revision: number;
	snapshot: string;
}

interface SnapshotLine {
	text: string;
	indent: number;
	role?: string;
	name: string;
	children: SnapshotLine[];
	/** The node itself or any descendant is an interactive control. */
	containsInteractive: boolean;
}

/** Parse indented snapshot YAML into a line tree, marking each node holding an interactive control. */
function parseSnapshot(snapshot: string): SnapshotLine[] {
	const roots = nestIndentedLines(snapshot, (text): SnapshotLine => {
		const body = text.trimStart().replace(/^-[ \t]*/, "");
		const role = /^([a-z][\w-]*)\b/i.exec(body)?.[1]?.toLowerCase();
		const name = (role ? body.slice(role.length) : body)
			.replace(/\[[^\]]*\]/g, "")
			.replace(/:\s*$/, "")
			.trim()
			.replace(/^(?:""|'')$/, "");
		const interactive = role !== undefined && INTERACTIVE_ROLES[role] === true;
		return { text, indent: lineIndent(text), role, name, children: [], containsInteractive: interactive };
	});
	const mark = (node: SnapshotLine): boolean => {
		for (const child of node.children) node.containsInteractive = mark(child) || node.containsInteractive;
		return node.containsInteractive;
	};
	for (const root of roots) mark(root);
	return roots;
}

function appendHref(text: string, role: string | undefined, hrefs: AriaHrefMap): string {
	if (role !== "link" || text.includes("[href=")) return text;
	const ref = /\[ref=(e\d+)\]/.exec(text)?.[1];
	const href = ref ? hrefs[ref] : undefined;
	if (!href) return text;
	const suffix = `[href=${JSON.stringify(href)}]`;
	return text.trimEnd().endsWith(":") ? `${text.trimEnd().slice(0, -1)} ${suffix}:` : `${text} ${suffix}`;
}

function renderSnapshot(
	nodes: readonly SnapshotLine[],
	options: SnapshotPostProcessOptions,
	hrefs: AriaHrefMap,
	indent: number,
): string[] {
	const output: string[] = [];
	for (const node of nodes) {
		if (options.interactive && !node.containsInteractive) continue;
		const promote =
			options.compact &&
			node.role !== undefined &&
			EMPTY_STRUCTURAL_ROLES.has(node.role) &&
			!node.name &&
			!node.containsInteractive;
		if (promote) {
			output.push(...renderSnapshot(node.children, options, hrefs, indent));
			continue;
		}
		output.push(`${" ".repeat(indent)}${appendHref(node.text.trimStart(), node.role, hrefs)}`);
		if (node.children.length > 0) {
			const originalStep = Math.max(2, node.children[0]!.indent - node.indent);
			output.push(...renderSnapshot(node.children, options, hrefs, indent + originalStep));
		}
	}
	return output;
}

/** Apply interactive, compact, and URL decorations to rendered ARIA YAML. */
export function postProcessAriaSnapshot(
	snapshot: string,
	options: SnapshotPostProcessOptions = {},
	hrefs: AriaHrefMap = {},
): string {
	if (!options.interactive && !options.compact && !options.urls) return snapshot;
	const roots = parseSnapshot(snapshot);
	if (roots.length === 0) return snapshot;
	return renderSnapshot(roots, options, options.urls ? hrefs : {}, roots[0]!.indent).join("\n");
}

const NODE_KEY = /^(\/?[a-z][\w-]*)(?: ("(?:[^"\\]|\\.)*"))?((?: \[[^\]]*\])*)/i;

/** A YAML scalar as Playwright writes it: double-quoted JSON-style, single-quoted with `''` escapes, or plain. */
function yamlScalar(value: string): string {
	if (value.startsWith('"')) {
		try {
			return String(JSON.parse(value));
		} catch {
			return value.slice(1, -1);
		}
	}
	if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
	return value;
}

function parseAriaNode(line: string): ActNode | undefined {
	const body = line.trimStart().replace(/^-[ \t]*/, "");
	let key = body;
	let rest: string | undefined;
	if (body.startsWith("'")) {
		// Playwright single-quotes a key that YAML would misread (`'button "a: b" [ref=e3]'`), doubling inner quotes.
		let end = 1;
		while (end < body.length && !(body[end] === "'" && body[end + 1] !== "'")) end += body[end] === "'" ? 2 : 1;
		key = body.slice(1, end).replaceAll("''", "'");
		rest = body.slice(end + 1);
	}
	const match = NODE_KEY.exec(key);
	if (!match) return undefined;
	const [whole, role, quoted, brackets] = match;
	rest ??= key.slice(whole.length);
	let ref: string | undefined;
	const attributes: string[] = [];
	for (const [, attribute] of brackets!.matchAll(/\[([^\]]*)\]/g)) {
		if (attribute!.startsWith("ref=")) ref = attribute!.slice(4);
		else attributes.push(attribute!);
	}
	const colon = /^:\s*(.*)$/.exec(rest);
	return {
		role: role!.toLowerCase(),
		name: quoted ? yamlScalar(quoted) : "",
		...(ref === undefined ? {} : { ref }),
		attributes,
		text: colon ? yamlScalar(colon[1]!.trim()) : "",
		children: [],
	};
}

/** Parse rendered ARIA snapshot YAML into its node tree; lines that name no role or property are skipped. */
export function parseAriaSnapshot(snapshot: string): ActNode[] {
	return nestIndentedLines(snapshot, parseAriaNode);
}

/** Extract the distinct eN refs present in rendered snapshot YAML. */
export function collectAriaSnapshotRefs(snapshot: string): string[] {
	const refs = new Set<string>();
	for (const match of snapshot.matchAll(/\[ref=(e\d+)\]/g)) refs.add(match[1]!);
	return [...refs];
}

/** Build a stable baseline key excluding the `diff` output-mode switch. */
export function ariaSnapshotBaselineKey(
	selector: string | undefined,
	options: SnapshotPostProcessOptions & { depth?: number; boxes?: boolean },
): string {
	return JSON.stringify({
		selector: selector ?? null,
		depth: options.depth ?? null,
		boxes: options.boxes ?? false,
		interactive: options.interactive ?? false,
		compact: options.compact ?? false,
		urls: options.urls ?? false,
	});
}

/** One unified-diff hunk replacing the changed middle of `oldText`, with up to three context lines. */
function unifiedReplacement(oldText: string, newText: string): string {
	const oldLines = oldText.split("\n");
	const newLines = newText.split("\n");
	let prefix = 0;
	while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
	let suffix = 0;
	while (
		suffix < oldLines.length - prefix &&
		suffix < newLines.length - prefix &&
		oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
	)
		suffix++;
	const start = Math.max(0, prefix - 3);
	const oldChangeEnd = oldLines.length - suffix;
	const newChangeEnd = newLines.length - suffix;
	const after = Math.min(3, suffix);
	return [
		`@@ -${start + 1},${oldChangeEnd + after - start} +${start + 1},${newChangeEnd + after - start} @@`,
		...oldLines.slice(start, prefix).map(line => ` ${line}`),
		...oldLines.slice(prefix, oldChangeEnd).map(line => `-${line}`),
		...newLines.slice(prefix, newChangeEnd).map(line => `+${line}`),
		...oldLines.slice(oldChangeEnd, oldChangeEnd + after).map(line => ` ${line}`),
	].join("\n");
}

/** Update one keyed snapshot baseline and return its compact revision result. */
export function diffAriaSnapshot(
	baselines: Map<string, AriaSnapshotBaseline>,
	key: string,
	url: string,
	snapshot: string,
): AriaSnapshotDiffResult {
	const previous = baselines.get(key);
	if (previous?.url === url && previous.snapshot === snapshot)
		return { status: "unchanged", revision: previous.revision };
	const revision = (previous?.revision ?? 0) + 1;
	baselines.set(key, { url, revision, snapshot });
	// Without a same-page baseline, or when the delta is no shorter than the snapshot, send it whole.
	const delta = previous?.url === url ? unifiedReplacement(previous.snapshot, snapshot) : snapshot;
	if (delta.length >= snapshot.length) return { status: "full", revision, snapshot };
	return { status: "delta", revision, baseRevision: revision - 1, delta };
}
