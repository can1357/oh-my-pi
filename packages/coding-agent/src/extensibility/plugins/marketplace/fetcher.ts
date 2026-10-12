/**
 * Marketplace catalog fetcher.
 *
 * Classifies a source string, resolves it, and loads the catalog.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isEnoent, logger, renameWithRetries } from "@oh-my-pi/pi-utils";
import {
	MarketplaceCatalogSchema,
	MarketplacePluginEntrySchema,
	MarketplacePluginEntryWithRootSchema,
} from "./schema";
import { type MarketplaceCatalog, type MarketplaceSourceType, nameSegmentCollisionKey } from "./types";

const GIT_CLONE_TIMEOUT_MS = 30 * 60 * 1000;

/** Remove abandoned clone checkouts on a later startup without touching in-flight clones. */
export async function pruneAbandonedMarketplaceClones(cacheDir: string): Promise<void> {
	const entries = await fs.readdir(cacheDir, { withFileTypes: true }).catch(err => {
		if (isEnoent(err)) return [];
		throw err;
	});
	const cutoff = Date.now() - GIT_CLONE_TIMEOUT_MS;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const match = /^\.tmp-clone-(\d{13})(?:-[\w-]+)?$/.exec(entry.name);
		if (!match || Number(match[1]) > cutoff) continue;
		await fs.rm(path.join(cacheDir, entry.name), { recursive: true, force: true }).catch(() => {});
	}
}

// ── Types ─────────────────────────────────────────────────────────────

export interface FetchResult {
	catalog: MarketplaceCatalog;
	/** For git sources: path to the cloned marketplace directory. */
	clonePath?: string;
}

// ── classifySource ────────────────────────────────────────────────────

/**
 * Detects Windows-style absolute paths cross-platform:
 *   C:\path, C:/path  → drive-letter + colon + separator
 *   \\server\share    → UNC path
 *
 * Needed because path.isAbsolute("C:\...") returns false on POSIX.
 */
const WIN_ABS_RE = /^[A-Za-z]:[/\\]|^\\\\/;

/**
 * GitHub owner/repo shorthand: lowercase alphanumeric + hyphens/dots, one slash.
 * Must NOT start with a protocol — that is ruled out by earlier checks.
 */
const GITHUB_SHORTHAND_RE = /^[a-z0-9-]+\/[a-z0-9._-]+$/i;

/**
 * Classify a marketplace source string into one of the four source types.
 *
 * Rules are ordered; the first match wins. Protocol/pattern checks (rules 1-3)
 * run before any path.isAbsolute() check so that SCP-style git@ URLs are
 * never misclassified as local paths on Windows.
 *
 * @throws if the source format is unrecognized.
 */
export function classifySource(source: string): MarketplaceSourceType {
	// Rule 1: HTTP(S) URLs — .json suffix → url, everything else → git
	if (source.startsWith("https://") || source.startsWith("http://")) {
		try {
			const { pathname } = new URL(source);
			return pathname.endsWith(".json") ? "url" : "git";
		} catch {
			// Malformed URL — treat as git
			return "git";
		}
	}

	// Rule 2: SCP-style SSH git URLs
	if (source.startsWith("git@") || source.startsWith("ssh://")) {
		return "git";
	}

	// Rule 3: GitHub owner/repo shorthand (no protocol, no leading slash)
	if (GITHUB_SHORTHAND_RE.test(source)) {
		return "github";
	}

	// Rule 4: Explicit relative or home-relative paths
	if (source.startsWith("./") || source.startsWith("~/")) {
		return "local";
	}

	// Rule 5: Absolute paths — POSIX via path.isAbsolute, Windows via regex
	if (path.isAbsolute(source) || WIN_ABS_RE.test(source)) {
		return "local";
	}

	throw new Error(`Unrecognized source format. Did you mean './${source}' (local) or 'owner/repo' (GitHub)?`);
}

// ── parseMarketplaceCatalog ───────────────────────────────────────────

/**
 * Parse and validate a marketplace.json catalog from raw JSON content.
 *
 * Structure is checked with `./schema`, the same definition published as
 * `marketplace-schema.json`. An invalid catalog throws; an invalid `plugins[]`
 * entry, or one whose name repeats an earlier entry ignoring case, is skipped
 * with a warning. Extra fields are preserved.
 */
export function parseMarketplaceCatalog(content: string, filePath: string): MarketplaceCatalog {
	let raw: unknown;
	try {
		raw = JSON.parse(content);
	} catch (err) {
		throw new Error(`Failed to parse marketplace catalog at ${filePath}: ${(err as Error).message}`);
	}

	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`Marketplace catalog at ${filePath} must be a JSON object`);
	}

	const catalog = MarketplaceCatalogSchema(raw);
	if (catalog instanceof type.errors) {
		throw new Error(`Missing or invalid field "${catalog[0].path.join(".")}" in catalog: ${filePath}`);
	}

	const metadata = catalog.metadata as Record<string, unknown> | undefined;
	const hasPluginRoot = typeof metadata?.pluginRoot === "string" && metadata.pluginRoot.length > 0;
	const entrySchema = hasPluginRoot ? MarketplacePluginEntryWithRootSchema : MarketplacePluginEntrySchema;

	const validPlugins: unknown[] = [];
	const pluginNameKeys = new Set<string>();
	for (const [i, entry] of catalog.plugins.entries()) {
		const plugin = entrySchema(entry);
		if (plugin instanceof type.errors) {
			const field = [`plugins[${i}]`, ...plugin[0].path].join(".");
			logger.warn(`Skipping invalid plugin entry: field "${field}" in ${filePath}`);
			continue;
		}
		const nameKey = nameSegmentCollisionKey(plugin.name);
		if (pluginNameKeys.has(nameKey)) {
			logger.warn(`Skipping plugin "${plugin.name}": name repeats an earlier entry ignoring case in ${filePath}`);
			continue;
		}
		pluginNameKeys.add(nameKey);
		validPlugins.push(entry);
	}
	const obj = raw as Record<string, unknown>;
	obj.plugins = validPlugins;

	// Extra fields are preserved — cast through unknown for type safety
	return obj as unknown as MarketplaceCatalog;
}

// ── fetchMarketplace ──────────────────────────────────────────────────

/**
 * Catalog paths tried in priority order: omp-namespaced override first, then
 * the Claude Code-compatible fallback so existing marketplaces keep loading.
 */
const CATALOG_RELATIVE_PATHS: readonly string[] = [".omp-plugin/marketplace.json", ".claude-plugin/marketplace.json"];

async function readMarketplaceCatalog(
	root: string,
	options: { relativeDisplayPaths?: boolean } = {},
): Promise<{ catalogPath: string; displayPath: string; content: string }> {
	const tried: string[] = [];
	for (const rel of CATALOG_RELATIVE_PATHS) {
		const catalogPath = path.join(root, ...rel.split("/"));
		const displayPath = options.relativeDisplayPaths ? rel : catalogPath;
		tried.push(displayPath);
		try {
			const content = await Bun.file(catalogPath).text();
			return { catalogPath, displayPath, content };
		} catch (err) {
			if (isEnoent(err)) continue;
			throw err;
		}
	}
	throw new Error(
		`Marketplace catalog not found at ${tried.map(p => `"${p}"`).join(" or ")}. ` +
			`Ensure the directory exists and contains one of: ${CATALOG_RELATIVE_PATHS.join(", ")}.`,
	);
}

/**
 * Expand a `~/...` path to an absolute path using os.homedir().
 * Other paths are returned unchanged.
 */
function expandHome(p: string): string {
	if (p.startsWith("~/")) {
		return path.join(os.homedir(), p.slice(2));
	}
	return p;
}

/**
 * Fetch a marketplace catalog from a source.
 *
 * Dispatches on the source type: local filesystem paths are read directly;
 * GitHub/git sources are cloned with `git`; URL sources are fetched over HTTP.
 *
 * @param source   Source identifier: path, GitHub shorthand, git URL, or HTTP URL.
 * @param cacheDir Cache directory root for non-local sources.
 */
export async function fetchMarketplace(source: string, cacheDir: string): Promise<FetchResult> {
	const type = classifySource(source);

	if (type === "local") {
		const resolved = path.resolve(expandHome(source));
		const { catalogPath, content } = await readMarketplaceCatalog(resolved);
		const catalog = parseMarketplaceCatalog(content, catalogPath);
		return { catalog };
	}

	if (type === "github") {
		const url = `https://github.com/${source}.git`;
		return cloneAndReadCatalog(url, source, cacheDir);
	}

	if (type === "git") {
		return cloneAndReadCatalog(source, source, cacheDir);
	}

	// type === "url"
	const response = await fetch(source, { signal: AbortSignal.timeout(60_000) });
	if (!response.ok) {
		throw new Error(
			`Failed to fetch marketplace catalog from ${source}: HTTP ${response.status} ${response.statusText}`,
		);
	}
	const text = await response.text();
	const catalog = parseMarketplaceCatalog(text, source);

	return { catalog };
}

// ── cloneAndReadCatalog ───────────────────────────────────────────────

/**
 * Clone a git repository and read its marketplace catalog.
 *
 * Clones to a temporary directory and reads the catalog. The caller is
 * responsible for promoting the clone to its final cache location via
 * `promoteCloneToCache` after any duplicate/drift checks pass.
 */
async function cloneAndReadCatalog(url: string, source: string, cacheDir: string): Promise<FetchResult> {
	await fs.mkdir(cacheDir, { recursive: true });
	const tmpDir = await fs.mkdtemp(path.join(cacheDir, `.tmp-clone-${Date.now()}-`));

	logger.debug(`[marketplace] cloning ${url} → ${tmpDir}`);
	try {
		await vcs.clone(url, tmpDir, { timeoutMs: GIT_CLONE_TIMEOUT_MS });
		const { displayPath, content } = await readMarketplaceCatalog(tmpDir, { relativeDisplayPaths: true });
		const catalog = parseMarketplaceCatalog(content, displayPath);
		return { catalog, clonePath: tmpDir };
	} catch (err) {
		await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
		throw new Error(`Cloned repository ${url}: ${(err as Error).message} (source: ${source})`, { cause: err });
	}
}

/**
 * Promote a temporary clone directory to its final cache location.
 *
 * Callers should invoke this only after duplicate/drift checks pass.
 * Removes any existing directory at the target path before renaming.
 */
export async function promoteCloneToCache(tmpDir: string, cacheDir: string, name: string): Promise<string> {
	const finalDir = path.join(cacheDir, name);
	await fs.rm(finalDir, { recursive: true, force: true });
	// Windows scanners can hold the files of the fresh clone for a few seconds.
	await renameWithRetries(tmpDir, finalDir);
	return finalDir;
}
