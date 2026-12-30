#!/usr/bin/env bun
/**
 * Regenerates the committed browser asset
 *
 *   src/tools/browser/aria/aria-snapshot.bundle.txt   ← bundled CJS module
 *
 * by fetching Playwright's injected ARIA-snapshot sources (pinned to
 * PLAYWRIGHT_TAG), wrapping them with a small entry, and bundling — all in a
 * throwaway temp dir. Only the bundle is committed; the upstream sources are NOT
 * vendored into the repo (no shipping both source + generated copies). This is a
 * dev-time, network-bound step, exactly like `generate-models`.
 *
 * The tab worker imports the `.txt` with `{ type: "text" }`, wraps it in a
 * `new Function` worker-side, and runs it via puppeteer's CDP evaluate (it
 * installs nothing on `window`). The committed output means binary and source
 * installs need no network or build step at runtime.
 *
 * Usage: bun scripts/generate-aria-snapshot.ts
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const PLAYWRIGHT_TAG = "v1.61.0";
const RAW_BASE = `https://raw.githubusercontent.com/microsoft/playwright/${PLAYWRIGHT_TAG}/packages`;

const OUTPUT = path.join(import.meta.dir, "..", "src", "tools", "browser", "aria", "aria-snapshot.bundle.txt");

// Upstream source path -> temp path (relative to the temp root).
const VENDOR_FILES: Array<[string, string]> = [
	["injected/src/ariaSnapshot.ts", "injected/ariaSnapshot.ts"],
	["injected/src/roleUtils.ts", "injected/roleUtils.ts"],
	["injected/src/domUtils.ts", "injected/domUtils.ts"],
	["isomorphic/ariaSnapshot.ts", "isomorphic/ariaSnapshot.ts"],
	["isomorphic/stringUtils.ts", "isomorphic/stringUtils.ts"],
	["isomorphic/cssTokenizer.ts", "isomorphic/cssTokenizer.ts"],
	["isomorphic/yaml.ts", "isomorphic/yaml.ts"],
];

// [anchor, matches, replacement] edits to Playwright's ariaSnapshot.ts that make a ref name one element. Another
// number of matches means that upstream changed there and the edit needs another look.
const REF_IDENTITY_EDITS: Array<[string, number, string]> = [
	// The module counter restarts with every evaluation of the bundle; counting on the document
	// never gives a removed element's ref to another one. The expando records that document, since
	// an element moved here from a frame carries a number this document may have given out too.
	[
		"(++lastRef)",
		1,
		`(document[Symbol.for("omp.ariaLastRef")] = (document[Symbol.for("omp.ariaLastRef")] ?? 0) + 1), document`,
	],
	// Playwright skips elements that take no pointer events before it compares role and name, which
	// would leave a renamed one its old ref.
	[
		"if (options.refs === 'interactable' &&",
		1,
		`const issued = ariaNodeElement(ariaNode)._ariaRef;
  if (issued && (issued.document !== document || issued.role !== ariaNode.role || issued.name !== ariaNode.name))
    delete ariaNodeElement(ariaNode)._ariaRef;
  if (options.refs === 'interactable' &&`,
	],
	// A form or control with a matching `name` shadows a string key on the document or its form. Two of the matches
	// come from the edit above.
	["._ariaRef", 4, `[Symbol.for("omp.ariaRef")]`],
];

// Entry wrapping the upstream modules. Always runs Playwright's `ai` mode so every
// node carries a `[ref=eN]` id; matched nodes get an `omp.ariaRef` symbol expando, kept while
// snapshots show the element with the same role and name. Installs nothing on `window`.
const ENTRY_SOURCE = `
import { generateAriaTree, renderAriaTree } from "./injected/ariaSnapshot";
import type { AriaNode } from "./isomorphic/ariaSnapshot";
import { normalizeWhiteSpace } from "./isomorphic/stringUtils";

export interface AriaSnapshotRequest {
	depth?: number;
	boxes?: boolean;
}

function walkElements(fn: (el: Element) => void): void {
	const walk = (root: { querySelectorAll(s: string): ArrayLike<Element> }): void => {
		for (const el of Array.from(root.querySelectorAll("*"))) {
			fn(el);
			const shadow = (el as Element & { shadowRoot?: { querySelectorAll(s: string): ArrayLike<Element> } | null }).shadowRoot;
			if (shadow) walk(shadow);
		}
	};
	walk(document as unknown as { querySelectorAll(s: string): ArrayLike<Element> });
}
const ARIA_REF = Symbol.for("omp.ariaRef");
type RefElement = Element & { [ARIA_REF]?: { role: string; name: string; ref: string; document: Document } };

// Masks every [text, bullets] pair in every name, prop and text child of the tree. Matches are found
// in the original text, so overlapping passwords (\`abc\`, \`bcd\` in \`abcd\`) are masked whole.
function maskAriaNode(node: AriaNode, forms: Array<[string, string]>): void {
	const mask = (text: string): string => {
		// [start, end, bullets minus matched length] of every match, merged where they overlap.
		const hits: Array<[number, number, number]> = [];
		for (const [form, bullets] of forms) {
			for (let at = text.indexOf(form); at >= 0; at = text.indexOf(form, at + 1)) {
				hits.push([at, at + form.length, bullets.length - form.length]);
			}
		}
		if (!hits.length) return text;
		hits.sort((a, b) => a[0] - b[0]);
		let out = "";
		let cursor = 0;
		for (let i = 0; i < hits.length; ) {
			let [start, end, extra] = hits[i++];
			while (i < hits.length && hits[i][0] < end) {
				end = Math.max(end, hits[i][1]);
				extra = Math.max(extra, hits[i++][2]);
			}
			out += text.slice(cursor, start) + "\\u2022".repeat(end - start + extra);
			cursor = end;
		}
		return out + text.slice(cursor);
	};
	node.name = mask(node.name);
	for (const key of Object.keys(node.props)) node.props[key] = mask(node.props[key]);
	node.children = node.children.map(child => {
		if (typeof child === "string") return mask(child);
		maskAriaNode(child, forms);
		return child;
	});
}

export function ariaSnapshot(root: Element | null, request: AriaSnapshotRequest = {}): string {
	const target = root ?? document.body ?? document.documentElement;
	const options = { mode: "ai", depth: request.depth, boxes: request.boxes } as const;
	// Playwright reads a text input's live value for the textbox's child text and for the
	// accessible name of any control that labels itself by it (aria-labelledby, embedded
	// controls), password fields included. While the tree is built, every password input
	// reports one bullet per character instead, as the screen and Chrome's accessibility
	// tree do, so a typed or saved password never reaches a snapshot. Matching by local
	// name covers XHTML pages and inputs adopted from another frame. No page task runs
	// before the getters are removed; an own \`value\` property the page installed (React
	// tracks input changes with one) is put back as it was. A value the page made
	// unpatchable (non-configurable, or a non-extensible input) is masked in the built tree
	// instead, before rendering escapes it, in its raw and whitespace-normalized forms. A
	// page getter that throws reads as empty here, so one odd field cannot fail the snapshot.
	const masked: Array<[HTMLInputElement, PropertyDescriptor | undefined]> = [];
	const pinned: Array<[string, string]> = [];
	try {
		walkElements(el => {
			const input = el as HTMLInputElement;
			if (input.localName !== "input" || input.type !== "password") return;
			const own = Object.getOwnPropertyDescriptor(input, "value");
			let value = "";
			try {
				value = input.value;
			} catch {}
			const bullets = "\\u2022".repeat(value.length);
			if (own ? !own.configurable : !Object.isExtensible(input)) {
				for (const form of new Set([value, normalizeWhiteSpace(value)])) if (form) pinned.push([form, bullets]);
				return;
			}
			Object.defineProperty(input, "value", { configurable: true, get: () => bullets });
			masked.push([input, own]);
		});
		const tree = generateAriaTree(target, options);
		if (pinned.length) maskAriaNode(tree.root, pinned);
		return renderAriaTree(tree, options).text;
	} finally {
		for (const [input, own] of masked) {
			if (own) Object.defineProperty(input, "value", own);
			else Reflect.deleteProperty(input, "value");
		}
	}
}

export function resolveAriaRef(ref: string): Element | null {
	let found: Element | null = null;
	walkElements(el => {
		const issued = (el as RefElement)[ARIA_REF];
		if (!found && issued?.ref === ref && issued.document === document) found = el;
	});
	return found;
}
`;

async function main(): Promise<void> {
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-aria-"));
	try {
		// Fetch pinned upstream sources into the temp dir.
		for (const [src, dst] of VENDOR_FILES) {
			const url = `${RAW_BASE}/${src}`;
			const res = await fetch(url);
			if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
			let source = await res.text();
			if (dst === "injected/ariaSnapshot.ts") {
				for (const [anchor, matches, replacement] of REF_IDENTITY_EDITS) {
					const found = source.split(anchor).length - 1;
					if (found !== matches) {
						throw new Error(`${src}: ${JSON.stringify(anchor)} found ${found} times, expected ${matches}`);
					}
					source = source.replaceAll(anchor, replacement);
				}
			}
			await Bun.write(path.join(tmp, dst), source);
		}
		const entry = path.join(tmp, "entry.ts");
		await Bun.write(entry, ENTRY_SOURCE);

		// The injected sources import isomorphic modules via the `@isomorphic/*`
		// alias and the `yaml` package (type-only). Resolve the alias to the fetched
		// copies and stub `yaml` (only referenced from erased `import type`).
		const aliasPlugin: Bun.BunPlugin = {
			name: "aria-vendor-alias",
			setup(build) {
				build.onResolve({ filter: /^@isomorphic\// }, args => ({
					path: path.join(tmp, "isomorphic", `${args.path.slice("@isomorphic/".length)}.ts`),
				}));
				build.onResolve({ filter: /^yaml$/ }, () => ({ path: "yaml", namespace: "aria-yaml-stub" }));
				build.onLoad({ filter: /.*/, namespace: "aria-yaml-stub" }, () => ({
					contents: "export {};",
					loader: "ts",
				}));
			},
		};

		const result = await Bun.build({
			entrypoints: [entry],
			target: "browser",
			format: "cjs",
			minify: true,
			plugins: [aliasPlugin],
		});
		if (!result.success) {
			for (const log of result.logs) console.error(log);
			throw new Error("aria snapshot bundle failed");
		}
		const code = await result.outputs[0].text();
		const header = `// @generated by scripts/generate-aria-snapshot.ts from Playwright ${PLAYWRIGHT_TAG}\n// Bundled from Playwright's injected ARIA-snapshot sources (Apache-2.0, (c) Microsoft).\n// Do not edit by hand. Regenerate with: bun scripts/generate-aria-snapshot.ts\n`;
		await Bun.write(OUTPUT, header + code);
		console.log(`bundled ${path.relative(process.cwd(), OUTPUT)} (${code.length}b)`);
	} finally {
		await fs.rm(tmp, { recursive: true, force: true });
	}
}

await main();
