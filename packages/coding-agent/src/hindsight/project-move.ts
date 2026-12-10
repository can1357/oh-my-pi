/**
 * `omp mv --memories`: carry Hindsight project tags across a folder move.
 *
 * `per-project-tagged` scoping names a project by its root folder (`bank.ts`), so renaming that
 * folder leaves every memory under the old `project:` tag, which no session in the new folder
 * recalls. After the move, this finds the documents that belong to the moved folder and swaps
 * their tag.
 *
 * Retains record `project_key`, a hash of the install id and the root's real path. Before the
 * move this collects the keys of the roots inside the moved folder (its own and its moved
 * sessions'), so a document matches by key without the path ever leaving the machine, and a
 * folder of the same path on another machine never matches. Metadata cannot change once
 * retained, so a move records each moved document's new root locally (the
 * `hindsight_document_roots` table of the history database) and later moves read that first.
 * The record is written before any update, with the tag the document carries until its update
 * is confirmed, so an interrupted move leaves documents a later move still finds.
 * Documents retained before `project_key` existed match through a moved session whose root lies
 * inside the moved folder.
 */
import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	getHistoryDbPath,
	getSavedInstallId,
	openSqliteDatabase,
	relativePathWithinNormalizedRoot,
	resolveEquivalentPath,
} from "@oh-my-pi/pi-utils";
import { Settings } from "../config/settings";
import { memoryNoticeErrorText } from "../memory-backend/messages";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { cfgHindsightApiUrl } from "./settings";
import type { MovedSession } from "../session/project-move";
import { computeBankScope, projectKeyOf, projectTagOf } from "./bank";
import { createHindsightClient, type HindsightApi } from "./client";
import { type HindsightConfig, isHindsightConfigured, loadHindsightConfig } from "./config";
import { destinationKey } from "./outbox";

const PAGE = 100;
/** How long a move waits for retains the server accepted but has not stored yet. */
const SETTLE_MS = 60_000;
const SETTLE_POLL_MS = 1_000;

/** The client calls a retag makes. */
export type ProjectMemoryClient = Pick<
	HindsightApi,
	"listDocuments" | "updateDocument" | "getDocument" | "listOperations"
>;

export interface ProjectMemoryMove {
	bankId: string;
	/** The moved folder before and after the move; `from` may list the given and the real path. */
	from: readonly string[];
	to: string;
	/** Roots earlier moves recorded, by document id; they win over the retained metadata. */
	knownRoots: ReadonlyMap<string, KnownRoot>;
	/** Old roots inside the moved folder by their `project_key`: the tag each carried and its real path. */
	keys: ReadonlyMap<string, { tag: string; root: string }>;
	/** Tags the moved folder's documents can carry: those of the roots in `keys`. */
	oldTags: ReadonlySet<string>;
	/** Moved sessions by journal id whose old root lies inside the moved folder: that root's tag and the root. */
	sessions: ReadonlyMap<string, { tag: string; root: string }>;
	/** The project tag of a directory after the move, and the folder it names. */
	scopeAfter: (directory: string) => { tag: string; root: string };
	/** How long to wait for accepted retains before scanning; default one minute. */
	settleMs?: number;
	/**
	 * Persists the moved documents' new roots: first all of them, before any update is sent, then
	 * those whose update was confirmed, without their pending tag.
	 */
	recordRoots?: (roots: readonly RootRecord[]) => Promise<void>;
}

/** A root an earlier move recorded for a document. */
export interface KnownRoot {
	root: string;
	/** The old tag the document may still carry: its update was not confirmed. */
	pending?: string;
}

export interface RootRecord extends KnownRoot {
	id: string;
}

export interface ProjectMemoryMoveResult {
	/** Documents retagged, by old and new tag. */
	moved: { from: string; to: string; documents: number; memories: number }[];
	/** Documents whose update failed. */
	failed: { id: string; error: string }[];
	/** A listing failed, so documents of these tags may remain under the old tag. */
	unscanned: { tag: string; error: string }[];
	/** New roots of the documents that moved, retagged or not, for later moves. */
	roots: RootRecord[];
	/** Retains were still processing when the wait ran out; documents they create keep the old tag. */
	unsettled: boolean;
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
	document_metadata?: { project_key?: unknown; session_id?: unknown } | null;
}

/** Lists every document carrying `tag`; all pages are read before any update shifts the offsets. */
async function documentsTagged(client: ProjectMemoryClient, bankId: string, tag: string): Promise<DocumentItem[]> {
	const items: DocumentItem[] = [];
	for (let offset = 0; ; offset += PAGE) {
		const page = await client.listDocuments(bankId, { tags: [tag], tagsMatch: "any_strict", limit: PAGE, offset });
		const batch = Array.isArray(page.items) ? (page.items as DocumentItem[]) : [];
		items.push(...batch);
		if (batch.length < PAGE) return items;
	}
}

function errorText(error: unknown): string {
	return memoryNoticeErrorText(error instanceof Error ? error.message : String(error));
}

/**
 * Waits, up to `timeoutMs`, until the bank has no retain the server accepted but has not turned
 * into a document yet: one created after the scan would keep the old tag. False on timeout.
 */
async function retainsSettled(client: ProjectMemoryClient, bankId: string, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		let busy = false;
		// Pending first: a retain that starts processing between the two reads is still seen.
		for (const status of ["pending", "processing"]) {
			const page = await client.listOperations(bankId, status);
			const operations = Array.isArray(page.operations) ? page.operations : [];
			// Past one page of 100, unseen operations may be retains.
			busy ||=
				(typeof page.total === "number" && page.total > operations.length) ||
				operations.some(
					(op: { operation_type?: unknown }) =>
						typeof op?.operation_type === "string" && op.operation_type.includes("retain"),
				);
		}
		if (!busy) return true;
		if (Date.now() >= deadline) return false;
		await Bun.sleep(SETTLE_POLL_MS);
	}
}

export async function moveProjectMemories(
	client: ProjectMemoryClient,
	move: ProjectMemoryMove,
): Promise<ProjectMemoryMoveResult> {
	const result: ProjectMemoryMoveResult = { moved: [], failed: [], unscanned: [], roots: [], unsettled: false };
	const retags = new Map<string, Retag>();
	const seen = new Set<string>();
	const inside = (root: string): string | undefined => {
		for (const from of move.from) {
			const relative = relativePathWithinNormalizedRoot(from, root);
			if (relative !== null) return path.join(move.to, relative);
		}
		return undefined;
	};
	// A document whose update an earlier move did not confirm may still carry that move's old tag.
	const scanTags = new Set(move.oldTags);
	for (const { root, pending } of move.knownRoots.values())
		if (pending !== undefined && inside(resolveEquivalentPath(root, { throughMissing: true })) !== undefined)
			scanTags.add(pending);
	result.unsettled = !(await retainsSettled(client, move.bankId, move.settleMs ?? SETTLE_MS).catch(() => false));
	for (const oldTag of scanTags) {
		let documents: DocumentItem[];
		try {
			documents = await documentsTagged(client, move.bankId, oldTag);
		} catch (error) {
			result.unscanned.push({ tag: oldTag, error: errorText(error) });
			continue;
		}
		for (const doc of documents) {
			const { id, tags } = doc;
			// A document is taken once, under the tag that names its root; another of its tags may come first.
			if (typeof id !== "string" || seen.has(id) || !Array.isArray(tags) || !tags.includes(oldTag)) continue;
			const metadata = doc.document_metadata ?? {};
			// The owner: a root an earlier move recorded wins; else the key's or the legacy session's.
			// Each names the tag it carried, and a document under another tag is not this owner's.
			const known = move.knownRoots.get(id);
			let owner: { tag: string; root: string; pending?: string } | undefined;
			if (known !== undefined)
				owner = {
					tag: `project:${path.basename(known.root).toLowerCase()}`,
					root: resolveEquivalentPath(known.root, { throughMissing: true }),
					pending: known.pending,
				};
			else if (typeof metadata.project_key === "string") owner = move.keys.get(metadata.project_key);
			else if (typeof metadata.session_id === "string") owner = move.sessions.get(metadata.session_id);
			if (owner === undefined || (owner.tag !== oldTag && owner.pending !== oldTag)) continue;
			const movedDir = inside(owner.root);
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

	// Recorded before any update, with the old tag as pending: a move interrupted here, or a PATCH
	// whose reply is lost, leaves a record that sends a later move of the new folder to that tag.
	const records = new Map<string, RootRecord>();
	for (const record of result.roots) records.set(record.id, record);
	for (const retag of retags.values()) records.set(retag.id, { id: retag.id, root: retag.root, pending: retag.from });
	await move.recordRoots?.([...records.values()]);
	const confirmed: RootRecord[] = [];
	const totals = new Map<string, ProjectMemoryMoveResult["moved"][number]>();
	for (const retag of retags.values()) {
		try {
			await client.updateDocument(move.bankId, retag.id, { removeTags: [retag.from], addTags: [retag.to] });
		} catch (error) {
			// The server may have applied the update and lost the reply: read the document once.
			const current = await client.getDocument(move.bankId, retag.id).catch(() => null);
			const tags = current?.tags;
			if (!Array.isArray(tags) || !tags.includes(retag.to) || tags.includes(retag.from)) {
				result.failed.push({ id: retag.id, error: errorText(error) });
				continue;
			}
		}
		const record = { id: retag.id, root: retag.root };
		records.set(retag.id, record);
		confirmed.push(record);
		const key = `${retag.from}\0${retag.to}`;
		const total = totals.get(key) ?? { from: retag.from, to: retag.to, documents: 0, memories: 0 };
		total.documents += 1;
		total.memories += retag.memories;
		totals.set(key, total);
	}
	result.roots = [...records.values()];
	result.moved = [...totals.values()];
	// A pending tag left behind only makes a later move list that tag too.
	if (confirmed.length > 0) await move.recordRoots?.(confirmed).catch(() => {});
	return result;
}

const ROOTS_TABLE =
	"CREATE TABLE IF NOT EXISTS hindsight_document_roots (destination TEXT NOT NULL, document_id TEXT NOT NULL, root TEXT NOT NULL, pending_tag TEXT, PRIMARY KEY (destination, document_id))";

/**
 * The roots earlier moves recorded for the documents of one destination (`destinationKey`:
 * server and bank, since two servers can hold the same document id in a bank of the same name).
 */
export async function readDocumentRoots(destination: string): Promise<Map<string, KnownRoot>> {
	const roots = new Map<string, KnownRoot>();
	if (!fs.existsSync(getHistoryDbPath())) return roots;
	// The shared opener retries while another process holds the database busy.
	using db = await openSqliteDatabase(getHistoryDbPath(), (db: Database) => db);
	if (
		db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hindsight_document_roots'").get() === null
	)
		return roots;
	for (const { document_id, root, pending_tag } of db
		.query<{ document_id: string; root: string; pending_tag: string | null }, [string]>(
			"SELECT document_id, root, pending_tag FROM hindsight_document_roots WHERE destination = ?",
		)
		.all(destination))
		roots.set(document_id, pending_tag === null ? { root } : { root, pending: pending_tag });
	return roots;
}

/** Records the roots a move gave one destination's documents. */
export async function writeDocumentRoots(destination: string, roots: readonly RootRecord[]): Promise<void> {
	if (roots.length === 0) return;
	using db = await openSqliteDatabase(getHistoryDbPath(), (db: Database) => db);
	db.run(ROOTS_TABLE);
	const upsert = db.query("INSERT OR REPLACE INTO hindsight_document_roots VALUES (?, ?, ?, ?)");
	db.transaction(() => {
		for (const { id, root, pending } of roots) upsert.run(destination, id, root, pending ?? null);
	})();
}

/**
 * The settings a retag depends on; source and destination must agree on all of them. The server
 * must come from the operator (environment, own config, `--config`), never from a project's own
 * `.omp` settings: the token goes with every request.
 */
function target(
	settings: Settings,
	directory: string,
): (HindsightConfig & { hindsightApiUrl: string; bankId: string }) | string {
	if (cfgMemoryBackend.get(settings) !== "hindsight") return "memory.backend is not hindsight";
	if (cfgHindsightApiUrl.provenance(settings) === "project")
		return "the project's own settings choose hindsight.apiUrl; set it in your config or HINDSIGHT_API_URL";
	const config = loadHindsightConfig(settings);
	if (!isHindsightConfigured(config)) return "hindsight.apiUrl is not set";
	if (config.scoping !== "per-project-tagged") return `hindsight.scoping is ${config.scoping}, not per-project-tagged`;
	return { ...config, bankId: computeBankScope(config, directory).bankId };
}

export interface ProjectMemoryMover {
	/** For `moveProject`'s `beforeMove`: reads the old roots and tags while the old paths exist. */
	beforeMove: (sessions: readonly MovedSession[]) => void;
	/**
	 * After the move: retags the moved folder's memories and returns the lines to report. Never
	 * throws: settings and server failures become lines too. The caller holds the memory-move
	 * lock across the move and this call, so a second `omp mv --memories` cannot scan meanwhile.
	 */
	afterMove: (destination: string) => Promise<string[]>;
}

/**
 * The memory half of `omp mv --memories`, or a reason it cannot run. The server must come from
 * the operator's own config or environment, and the source and destination settings must name
 * the same server, token and bank, so a move never sends the token anywhere new.
 */
export async function projectMemoryMover(source: string): Promise<ProjectMemoryMover | string> {
	const given = path.resolve(source);
	const before = target(await Settings.loadReadOnly({ cwd: given }), given);
	if (typeof before === "string") return before;
	// Keys hash the install id; one this process could not save matches no retained key.
	if (getSavedInstallId() === undefined)
		return "the install id (~/.omp/install-id) cannot be read or saved, so retained project keys cannot be matched";
	const from = [given];
	const keys = new Map<string, { tag: string; root: string }>();
	const oldTags = new Set<string>();
	const sessions = new Map<string, { tag: string; root: string }>();
	let unread: string | undefined;
	const collect = (directory: string) => {
		const { tag, root } = projectTagOf(directory);
		// `projectKeyOf` canonicalizes as the retain did; the real path is what the move compares.
		const owner = { tag, root: resolveEquivalentPath(root, { throughMissing: true }) };
		if (!from.some(dir => relativePathWithinNormalizedRoot(dir, owner.root) !== null)) return undefined;
		const key = projectKeyOf(root);
		if (key !== undefined) keys.set(key, owner);
		oldTags.add(tag);
		return owner;
	};
	return {
		beforeMove(moved) {
			// Memory never blocks the folder move: a failure here is reported after it.
			try {
				const real = fs.realpathSync(given);
				if (real !== given) from.unshift(real);
				collect(real);
				for (const session of moved) {
					const owner = collect(session.cwd);
					if (owner) sessions.set(session.id, owner);
				}
			} catch (error) {
				unread = errorText(error);
			}
		},
		async afterMove(destination) {
			try {
				if (unread !== undefined) return [`Hindsight memories were not retagged: ${unread}`];
				const after = target(await Settings.loadReadOnly({ cwd: destination }), destination);
				if (typeof after === "string") return [`Hindsight memories were not retagged: at the new path, ${after}.`];
				if (
					after.hindsightApiUrl !== before.hindsightApiUrl ||
					after.hindsightApiToken !== before.hindsightApiToken ||
					after.bankId !== before.bankId
				)
					return [
						"Hindsight memories were not retagged: the new path's settings name another server, token or bank.",
					];
				const key = destinationKey(before.hindsightApiUrl, before.bankId);
				const result = await moveProjectMemories(createHindsightClient(before), {
					bankId: before.bankId,
					from,
					to: destination,
					knownRoots: await readDocumentRoots(key),
					keys,
					oldTags,
					sessions,
					scopeAfter: projectTagOf,
					recordRoots: roots => writeDocumentRoots(key, roots),
				});
				const lines = result.moved.map(
					({ from: oldTag, to: newTag, documents, memories }) =>
						`Hindsight: moved ${documents} document(s) (${memories} memories) from ${oldTag} to ${newTag}; the server rebuilds their observations.`,
				);
				if (result.unsettled)
					lines.push(
						"Hindsight: could not confirm the server had stored every retain; documents it stores later keep the old tag.",
					);
				for (const { tag, error } of result.unscanned)
					lines.push(
						`Hindsight: could not list ${tag} (${error}); its memories of this folder may keep the old tag.`,
					);
				if (result.failed.length > 0)
					lines.push(
						`Hindsight: ${result.failed.length} document(s) kept the old tag (${result.failed[0].error}); retag them on the server.`,
					);
				return lines;
			} catch (error) {
				return [`Hindsight memories were not retagged: ${errorText(error)}`];
			}
		},
	};
}
