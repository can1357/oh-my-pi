/**
 * Carry Hindsight project tags across `omp mv`.
 *
 * `per-project-tagged` scoping names a project by its root folder (`bank.ts`), so renaming that
 * folder leaves every memory under the old `project:` tag, which no session in the new folder
 * recalls. After a move, this finds the documents that belong to the moved folder and swaps
 * their tag.
 *
 * A document's root is the folder its current tag names. Retains record it as `project_root`
 * metadata, which cannot change afterwards, so a move records each moved document's new root
 * locally (the `hindsight_document_roots` table of the history database) and later moves read
 * that first. A document belongs to the moved folder when its root lies inside it, or, for
 * documents retained before `project_root` existed, when its `session_id` is a moved session's.
 * Documents of another folder that shares the old name keep their tag.
 */
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { getHistoryDbPath, relativePathWithinNormalizedRoot, resolveEquivalentPath } from "@oh-my-pi/pi-utils";
import { getDbBusyTimeoutMs } from "@oh-my-pi/pi-utils/env";
import { Settings } from "../config/settings";
import { cfgMemoryBackend } from "../memory-backend/settings";
import type { MovedSession } from "../session/project-move";
import { computeBankScope, projectTagOf } from "./bank";
import { createHindsightClient, type HindsightClientApi } from "./client";
import { isHindsightConfigured, loadHindsightConfig } from "./config";
import { destinationKey } from "./outbox";

const PAGE = 100;

export interface ProjectMemoryMove {
	bankId: string;
	/** The moved folder before and after the move; `from` may list the given and the real path. */
	from: readonly string[];
	to: string;
	/** Roots earlier moves recorded, by document id; they win over `project_root` metadata. */
	knownRoots: ReadonlyMap<string, string>;
	/** Tags the moved folder's documents can carry: the folder's own and each moved session's. */
	oldTags: ReadonlySet<string>;
	/** Moved sessions by journal id: their tag before the move and their working directory after it. */
	sessions: ReadonlyMap<string, { tag: string; movedCwd: string }>;
	/** The project tag of a directory after the move, and the folder it names. */
	scopeAfter: (directory: string) => { tag: string; root: string };
}

export interface ProjectMemoryMoveResult {
	/** Documents retagged, by old and new tag. */
	moved: { from: string; to: string; documents: number; memories: number }[];
	/** Documents whose update failed. */
	failed: { id: string; error: string }[];
	/** A listing failed, so documents of these tags may remain under the old tag. */
	unscanned: { tag: string; error: string }[];
	/** New roots of the documents that moved, retagged or not, for later moves. */
	roots: { id: string; root: string }[];
}

interface Retag {
	id: string;
	from: string;
	to: string;
	root: string;
	memories: number;
}

/** The fields of a `GET /documents` item this reads; the server may omit any. */
interface DocumentItem {
	id?: unknown;
	tags?: unknown;
	memory_unit_count?: unknown;
	document_metadata?: { project_root?: unknown; session_id?: unknown } | null;
}

/** Lists every document carrying `tag`; all pages are read before any update shifts the offsets. */
async function documentsTagged(client: HindsightClientApi, bankId: string, tag: string): Promise<DocumentItem[]> {
	const items: DocumentItem[] = [];
	for (let offset = 0; ; offset += PAGE) {
		const page = await client.listDocuments(bankId, { tags: [tag], tagsMatch: "any_strict", limit: PAGE, offset });
		const batch = Array.isArray(page.items) ? (page.items as DocumentItem[]) : [];
		items.push(...batch);
		if (batch.length < PAGE) return items;
	}
}

export async function moveProjectMemories(
	client: HindsightClientApi,
	move: ProjectMemoryMove,
): Promise<ProjectMemoryMoveResult> {
	const result: ProjectMemoryMoveResult = { moved: [], failed: [], unscanned: [], roots: [] };
	const retags = new Map<string, Retag>();
	const seen = new Set<string>();
	for (const oldTag of move.oldTags) {
		let documents: DocumentItem[];
		try {
			documents = await documentsTagged(client, move.bankId, oldTag);
		} catch (error) {
			result.unscanned.push({ tag: oldTag, error: error instanceof Error ? error.message : String(error) });
			continue;
		}
		for (const doc of documents) {
			const { id, tags } = doc;
			// A document is taken once, under the tag that names its root; another of its tags may come first.
			if (typeof id !== "string" || seen.has(id) || !Array.isArray(tags) || !tags.includes(oldTag)) continue;
			const metadata = doc.document_metadata ?? {};
			const recorded =
				move.knownRoots.get(id) ?? (typeof metadata.project_root === "string" ? metadata.project_root : undefined);
			let movedDir: string | undefined;
			if (recorded !== undefined) {
				// Retains record the root as the session spelled it (`/tmp` or `/private/tmp`); the folder
				// is gone by now, so its symlinked parents resolve through the missing suffix.
				const root = resolveEquivalentPath(recorded, { throughMissing: true });
				// The tag names this root; another tag on the document is not ours to move.
				if (`project:${path.basename(root).toLowerCase()}` !== oldTag) continue;
				for (const from of move.from) {
					const relative = relativePathWithinNormalizedRoot(from, root);
					if (relative !== null) {
						movedDir = path.join(move.to, relative);
						break;
					}
				}
			} else if (typeof metadata.session_id === "string") {
				const session = move.sessions.get(metadata.session_id);
				if (session?.tag === oldTag) movedDir = session.movedCwd;
			}
			if (movedDir === undefined) continue;
			seen.add(id);
			const after = move.scopeAfter(movedDir);
			if (after.tag === oldTag) {
				result.roots.push({ id, root: after.root });
				continue;
			}
			const memories = typeof doc.memory_unit_count === "number" ? doc.memory_unit_count : 0;
			retags.set(id, { id, from: oldTag, to: after.tag, root: after.root, memories });
		}
	}

	const totals = new Map<string, ProjectMemoryMoveResult["moved"][number]>();
	for (const retag of retags.values()) {
		try {
			await client.updateDocument(move.bankId, retag.id, { removeTags: [retag.from], addTags: [retag.to] });
		} catch (error) {
			result.failed.push({ id: retag.id, error: error instanceof Error ? error.message : String(error) });
			continue;
		}
		result.roots.push({ id: retag.id, root: retag.root });
		const key = `${retag.from}\0${retag.to}`;
		const total = totals.get(key) ?? { from: retag.from, to: retag.to, documents: 0, memories: 0 };
		total.documents += 1;
		total.memories += retag.memories;
		totals.set(key, total);
	}
	result.moved = [...totals.values()];
	return result;
}

const ROOTS_TABLE =
	"CREATE TABLE IF NOT EXISTS hindsight_document_roots (destination TEXT NOT NULL, document_id TEXT NOT NULL, root TEXT NOT NULL, PRIMARY KEY (destination, document_id))";

function openRoots(readonly: boolean): Database | undefined {
	const file = getHistoryDbPath();
	if (readonly && !fs.existsSync(file)) return undefined;
	const db = new Database(file, readonly ? { readonly: true } : { create: true });
	db.run(`PRAGMA busy_timeout = ${getDbBusyTimeoutMs()}`);
	return db;
}

/**
 * The roots earlier moves recorded for the documents of one destination (`destinationKey`:
 * server and bank, since two servers can hold the same document id in a bank of the same name).
 */
export function readDocumentRoots(destination: string): Map<string, string> {
	using db = openRoots(true);
	const roots = new Map<string, string>();
	if (!db) return roots;
	if (
		db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hindsight_document_roots'").get() === null
	)
		return roots;
	for (const { document_id, root } of db
		.query<{ document_id: string; root: string }, [string]>(
			"SELECT document_id, root FROM hindsight_document_roots WHERE destination = ?",
		)
		.all(destination))
		roots.set(document_id, root);
	return roots;
}

/** Records the roots a move gave one destination's documents. */
export function writeDocumentRoots(destination: string, roots: readonly { id: string; root: string }[]): void {
	if (roots.length === 0) return;
	using db = openRoots(false);
	if (!db) return;
	db.run(ROOTS_TABLE);
	const upsert = db.query("INSERT OR REPLACE INTO hindsight_document_roots VALUES (?, ?, ?)");
	db.transaction(() => {
		for (const { id, root } of roots) upsert.run(destination, id, root);
	})();
}

export interface ProjectMemoryMover {
	/** For `moveProject`'s `beforeMove`: reads the old tags while the old paths exist. */
	beforeMove: (sessions: readonly MovedSession[]) => void;
	/**
	 * Reads the moved folder's settings and, under Hindsight `per-project-tagged` scoping, retags
	 * its memories. Returns the lines to report; settings and server failures become lines too.
	 */
	afterMove: (destination: string) => Promise<string[]>;
}

/**
 * The memory half of `omp mv`. Before the move it reads only paths: settings are read after it,
 * from the folder at its new place (its project settings move with it), so `omp mv` reads no
 * settings for a move that does not happen. It finds documents under the folder's own tag and
 * the tags of its moved sessions; a nested project with no session left keeps its old tag.
 */
export function projectMemoryMover(source: string): ProjectMemoryMover {
	const given = path.resolve(source);
	const from = [given];
	const oldTags = new Set<string>();
	const sessions = new Map<string, { tag: string; movedCwd: string }>();
	let unread: string | undefined;
	return {
		beforeMove(moved) {
			// Memory never blocks the folder move: a failure here is reported after it.
			try {
				const real = fs.realpathSync(given);
				if (real !== given) from.unshift(real);
				oldTags.add(projectTagOf(real).tag);
				for (const session of moved) {
					const { tag } = projectTagOf(session.cwd);
					oldTags.add(tag);
					sessions.set(session.id, { tag, movedCwd: session.movedCwd });
				}
			} catch (error) {
				unread = error instanceof Error ? error.message : String(error);
			}
		},
		async afterMove(destination) {
			if (unread !== undefined) return [`Hindsight memories were not retagged: ${unread}`];
			const settings = await Settings.loadReadOnly({ cwd: destination });
			if (cfgMemoryBackend.get(settings) !== "hindsight") return [];
			const config = loadHindsightConfig(settings);
			if (!isHindsightConfigured(config) || config.scoping !== "per-project-tagged") return [];
			const { bankId } = computeBankScope(config, destination);
			const key = destinationKey(config.hindsightApiUrl, bankId);
			const result = await moveProjectMemories(createHindsightClient(config), {
				bankId,
				from,
				to: destination,
				knownRoots: readDocumentRoots(key),
				oldTags,
				sessions,
				scopeAfter: projectTagOf,
			});
			const lines = result.moved.map(
				({ from: oldTag, to: newTag, documents, memories }) =>
					`Hindsight: moved ${documents} document(s) (${memories} memories) from ${oldTag} to ${newTag}; the server rebuilds their observations.`,
			);
			for (const { tag, error } of result.unscanned)
				lines.push(
					`Hindsight: could not list ${tag} (${error}); its memories of this folder may keep the old tag.`,
				);
			if (result.failed.length > 0)
				lines.push(
					`Hindsight: ${result.failed.length} document(s) kept the old tag (${result.failed[0].error}); retag them on the server.`,
				);
			try {
				writeDocumentRoots(key, result.roots);
			} catch (error) {
				lines.push(
					`Hindsight: could not record the moved documents' folder (${error instanceof Error ? error.message : String(error)}); a later move of it may miss them.`,
				);
			}
			return lines;
		},
	};
}
