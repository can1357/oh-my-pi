/**
 * Protocol handler for omp:// URLs.
 *
 * Serves statically embedded documentation files bundled at build time.
 *
 * URL forms:
 * - omp:// - Lists all available documentation files
 * - omp://<file>.md - Reads a specific documentation file
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getDocsCacheDir, logger } from "@oh-my-pi/pi-utils";
import {
	realpathIfExists,
	resolveContainedPath,
	resolveContainedPathForWrite,
	resolveContainedPathSync,
} from "../discovery/contained-path";
import ompDoc from "../prompts/internal-urls/omp.md" with { type: "text" };
import { getDocFilenames, getDocsDiskRoot, getEmbeddedDoc } from "./docs-index";
import { ompDocFilename, ompDocRel, ompDocsScopeEntries } from "./omp-scope";
import type {
	InternalResource,
	InternalUrl,
	ProtocolHandler,
	ResolveContext,
	SchemeSpec,
	UrlCompletion,
} from "./types";

/**
 * Repo `docs/` tree the embedded corpus is generated from. Only the
 * docs-index-owned root ({@link getDocsDiskRoot}) is ever probed: resolving
 * `docs/` relative to this module would land in the consumer's own tree
 * (their project's `docs/`, `node_modules/docs`) on installs where the
 * corpus is embedded.
 */
function docFileOnDisk(docPath: string): string | undefined {
	const root = getDocsDiskRoot();
	if (root === null || !getDocFilenames().includes(docPath)) return undefined;
	const resolution = resolveContainedPathSync(root, path.resolve(root, docPath));
	return resolution.status === "ok" ? resolution.realPath : undefined;
}

/** File a doc URL may link to, or `undefined` for the docs root and doc-less URLs. */
function docFileFor(url: InternalUrl): string | undefined {
	const docPath = ompDocRel(url);
	return docPath.length > 0 ? docFileOnDisk(docPath) : undefined;
}

/**
 * Handler for omp:// URLs.
 *
 * Resolves documentation file names to their content, or lists available docs.
 */
export class OmpProtocolHandler implements ProtocolHandler {
	readonly scheme = "omp";
	readonly spec: SchemeSpec = { backing: "virtual", selectors: "lines", immutable: true, linkable: true };

	/** Always advertised: harness docs are embedded in every build. */
	promptDoc(): string {
		return ompDoc.trim();
	}

	async resolve(url: InternalUrl): Promise<InternalResource> {
		const filename = ompDocFilename(url);
		// The docs root (`omp://`, `omp://docs`) names no doc. The grammar also
		// rejects absolute paths and `..` traversal.
		const docPath = ompDocRel(url);

		if (!filename || !docPath) {
			return this.#listDocs(url);
		}

		return this.#readDoc(docPath, filename, url);
	}

	/** The docs root expands to every embedded doc; a single-doc URL yields that doc (or throws when unknown). */
	async enumerate(url: InternalUrl, context?: ResolveContext): Promise<Array<{ url: string; content: string }>> {
		const docPath = ompDocRel(url);
		if (!docPath) {
			const entries = await ompDocsScopeEntries(context);
			if (entries.length === 0) {
				throw new Error("No documentation files found");
			}
			return entries;
		}
		const resource = await this.#readDoc(docPath, ompDocFilename(url), url);
		return [{ url: `omp://${docPath}`, content: resource.content }];
	}

	async complete(): Promise<UrlCompletion[]> {
		return getDocFilenames().map(value => ({ value }));
	}

	/**
	 * File a doc is read from in a source checkout, so sync render paths still
	 * have one to open. Most installs ship the corpus embedded and have nothing
	 * to name here: materializing a copy needs the embedded body, which only
	 * {@link getEmbeddedDoc} can inflate — off the render path.
	 */
	locateSync(url: InternalUrl): string | undefined {
		try {
			return docFileFor(url);
		} catch {
			// Malformed URLs locate to nothing, never throw, in a render path.
			return undefined;
		}
	}

	/**
	 * Cached copy of the doc behind `url`, so a transcript hyperlink has a real
	 * file to point at in every install, not only source checkouts. The docs
	 * root names no file, an unknown doc yields no link at all, and the embedded
	 * corpus is a gzip blob that only {@link getEmbeddedDoc} can inflate — async,
	 * off the render path, where {@link locateSync} cannot follow.
	 */
	async locate(url: InternalUrl): Promise<string | null> {
		const docPath = ompDocRel(url);
		if (!docPath) return null;
		const content = await getEmbeddedDoc(docPath);
		if (content === undefined) return null;
		return materializeOmpDoc(docPath, content);
	}

	async #listDocs(url: InternalUrl): Promise<InternalResource> {
		const filenames = getDocFilenames();
		if (filenames.length === 0) {
			throw new Error("No documentation files found");
		}

		const listing = filenames.map(f => `- [${f}](omp://${f})`).join("\n");
		const content = `# Documentation\n\n${filenames.length} files available:\n\n${listing}\n`;

		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
		};
	}

	async #readDoc(docPath: string, filename: string, url: InternalUrl): Promise<InternalResource> {
		const content = await getEmbeddedDoc(docPath);
		if (content === undefined) {
			const lookup = docPath.replace(/\.md$/, "");
			const suggestions = getDocFilenames()
				.filter(f => f.includes(lookup) || lookup.includes(f.replace(/\.md$/, "")))
				.slice(0, 5);
			const suffix =
				suggestions.length > 0
					? `\nDid you mean: ${suggestions.join(", ")}`
					: "\nUse omp:// to list available files.";
			throw new Error(`Documentation file not found: ${filename}${suffix}`);
		}

		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
		};
	}
}

/** SHA-256 prefix of a doc body's bytes. */
function digestOf(content: string): string {
	return new Bun.CryptoHasher("sha256").update(content).digest("hex").slice(0, 16);
}

/**
 * Materialize one embedded doc into the content-addressed read-only cache and
 * return its absolute path, or `null` when the cache is unwritable (the link
 * then falls back to plain text).
 *
 * The digest keys the doc body, not the install, so a rebuilt bundle or a dev
 * tree can never serve a stale file and concurrent renders write identical
 * bytes into distinct temp paths, racing harmlessly on the rename.
 *
 * Relative links to other docs cannot survive that layout as written: each
 * doc lives under its own digest dir, so `./other.md` in a cached copy points
 * at a sibling that was never cached there (a source checkout loses its
 * in-tree resolution the same way). The cached copy therefore rewrites each
 * corpus-relative destination to the target doc's cached path — relative to
 * this file, anchor and title preserved — and materializes the target first,
 * so the link resolves to a real cached file. Destinations outside the
 * corpus (anchors, external URLs, `../packages/...` source references) stay
 * as written. The bytes on disk are the rewritten body, so a cache hit is
 * verified against the rewritten body's digest, not the embedded body's.
 */
async function materializeOmpDoc(
	docPath: string,
	content: string,
	ancestors: Map<string, string> = new Map(),
): Promise<string | null> {
	const root = getDocsCacheDir();
	// The cache root can sit behind a symlink (`/var` → `/private/var`, a
	// symlinked `XDG_CACHE_HOME` or home directory). Containment is proven
	// against the filesystem-resolved root, so the target is joined to that
	// root as well: a target under the unresolved root resolves outside the
	// resolved one, which would drop every cache hit and make the link vanish
	// on the second render. A missing root has no realpath: fall back to the
	// absolute path (the override may be relative) so lexical containment
	// still proves; the mkdir below creates it and later renders resolve it
	// canonically.
	const realRoot = (await realpathIfExists(root)) ?? path.resolve(root);
	const digest = digestOf(content);
	const target = path.resolve(realRoot, digest, docPath);
	// A doc already being materialized by an ancestor on this call stack (a
	// link cycle) has a deterministic target the ancestor is about to write;
	// link to that path instead of recursing into it again.
	const ancestorTarget = ancestors.get(docPath);
	if (ancestorTarget !== undefined) {
		// A live ancestor (a link cycle) has passed its own containment check, but
		// a failed ancestor must never be reused: failures delete their guard
		// entry below, and this re-check refuses a path swapped outside the root
		// since that check, instead of returning it unchecked.
		return (await resolveContainedPathForWrite(realRoot, ancestorTarget)).status === "outside"
			? null
			: ancestorTarget;
	}
	ancestors.set(docPath, target);
	// Write-path containment: a missing leaf is only safe when every existing
	// ancestor resolves inside the cache root, so a symlinked digest dir (or
	// any symlinked prefix) is refused instead of being followed by mkdir and
	// the write. `missing` is the ordinary cache miss, which the write fills.
	const resolution = await resolveContainedPathForWrite(realRoot, target);
	if (resolution.status === "outside") {
		ancestors.delete(docPath);
		return null;
	}

	// Plan the link rewrites and collect the corpus targets to materialize.
	// An ancestor target's path is already known; any other target's path is
	// derived from its body's digest without touching its file yet.
	const corpus = new Set(getDocFilenames());
	const rewrites: Array<{ dest: string; normalized: string; replacement: string }> = [];
	const seenDests = new Set<string>();
	const pending = new Map<string, string>();
	for (const match of content.matchAll(/\]\((<[^>\s]+>|[^\s)]+)(?:[ \t]+(?:"[^"]*"|'[^']*'))?\)/g)) {
		const token = match[1];
		if (token === undefined) continue;
		const dest = token.startsWith("<") ? token.slice(1, -1) : token;
		if (seenDests.has(dest)) continue;
		seenDests.add(dest);
		const suffixAt = dest.search(/[#?]/);
		const destPath = suffixAt === -1 ? dest : dest.slice(0, suffixAt);
		const suffix = suffixAt === -1 ? "" : dest.slice(suffixAt);
		if (destPath.length === 0 || destPath.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(destPath)) continue;
		let decoded: string;
		try {
			decoded = decodeURIComponent(destPath);
		} catch {
			continue;
		}
		const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(docPath), decoded));
		if (!corpus.has(normalized)) continue;
		let targetPath: string;
		const ancestorPath = ancestors.get(normalized);
		if (ancestorPath !== undefined) {
			targetPath = ancestorPath;
		} else {
			const targetContent = await getEmbeddedDoc(normalized);
			if (targetContent === undefined) continue;
			pending.set(normalized, targetContent);
			targetPath = path.resolve(realRoot, digestOf(targetContent), normalized);
		}
		const rel = path.relative(path.dirname(target), targetPath).split(path.sep).join("/");
		rewrites.push({ dest, normalized, replacement: rel + suffix });
	}
	const buildRewritten = (failed: ReadonlySet<string>): string =>
		content.replace(
			/\]\((<[^>\s]+>|[^\s)]+)([ \t]+(?:"[^"]*"|'[^']*'))?\)/g,
			(whole: string, token: string, title: string | undefined) => {
				const dest = token.startsWith("<") ? token.slice(1, -1) : token;
				const rewrite = rewrites.find(entry => entry.dest === dest && !failed.has(entry.normalized));
				if (!rewrite) return whole;
				return `](${token.startsWith("<") ? `<${rewrite.replacement}>` : rewrite.replacement}${title ?? ""})`;
			},
		);
	let rewritten = buildRewritten(new Set());
	// Materialize each linked doc first so a rewritten destination resolves
	// to a file that exists, and so a cache hit below revalidates them: a
	// nested doc changed or evicted since this file was written (e.g. an
	// upgrade) must not leave the hit serving stale or dangling links.
	// Ancestor targets are written by the ancestor; a target that refuses
	// (containment) keeps its original destination.
	const failed = new Set<string>();
	for (const [normalized, targetContent] of pending) {
		if ((await materializeOmpDoc(normalized, targetContent, ancestors)) === null) failed.add(normalized);
	}
	if (failed.size > 0) rewritten = buildRewritten(failed);
	if (resolution.status === "ok") {
		// The path is content-addressed: a hit is only valid while the bytes
		// still hash to the rewritten body they were written from, with the
		// linked docs revalidated above. A replaced file (same path,
		// different body), or a linked doc that changed or now refuses,
		// changes the expected body and is regenerated below.
		if ((await hashFileDigest(target)) === digestOf(rewritten)) return target;
	}

	// The random suffix keeps concurrent writers of the same doc from colliding
	// on one temp path before the atomic rename.
	const tempPath = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		await fs.mkdir(path.dirname(target), { recursive: true });
		// Recheck the now-existing parent: a component could have been swapped
		// for a symlink between the pre-check and the mkdir.
		if ((await resolveContainedPath(realRoot, path.dirname(target))).status !== "ok") {
			ancestors.delete(docPath);
			return null;
		}
		await Bun.write(tempPath, rewritten, { mode: 0o444 });
		await fs.rename(tempPath, target);
	} catch (error) {
		await fs.rm(tempPath, { force: true }).catch(() => undefined);
		logger.debug("omp:// doc materialization failed", { docPath, error: String(error) });
		ancestors.delete(docPath);
		return null;
	}
	return target;
}

/** SHA-256 prefix of a file's bytes, or `null` when it cannot be read. */
async function hashFileDigest(file: string): Promise<string | null> {
	try {
		return new Bun.CryptoHasher("sha256")
			.update(await fs.readFile(file))
			.digest("hex")
			.slice(0, 16);
	} catch {
		return null;
	}
}
