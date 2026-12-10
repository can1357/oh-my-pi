import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { ListDocumentsOptions, UpdateDocumentOptions } from "../src/hindsight/client";
import { moveProjectMemories, type ProjectMemoryClient, type ProjectMemoryMove } from "../src/hindsight/project-move";

type Doc = {
	id: string;
	tags: string[];
	memory_unit_count: number;
	document_metadata: Record<string, string>;
};

/**
 * An in-memory bank whose listing pages by offset and whose updates apply `remove_tags` then
 * `add_tags`. `fail.update` refuses those ids; `fail.lostReply` applies the update, then throws.
 * `retainsLeft` is how many operation polls still report a pending retain.
 */
function fakeBank(
	docs: Doc[],
	fail: { list?: boolean; update?: Set<string>; lostReply?: Set<string>; retainsLeft?: number } = {},
) {
	const updates: { id: string; options: UpdateDocumentOptions }[] = [];
	let retainsLeft = fail.retainsLeft ?? 0;
	const client: ProjectMemoryClient = {
		async listOperations(_bankId: string, status: string) {
			if (status !== "pending" || retainsLeft === 0) return { operations: [] };
			retainsLeft -= 1;
			return { operations: [{ operation_type: "batch_retain", status }] };
		},
		async listDocuments(_bankId: string, options?: ListDocumentsOptions) {
			if (fail.list) throw new Error("listing failed");
			const tag = options?.tags?.[0];
			const matching = docs.filter(doc => tag !== undefined && doc.tags.includes(tag));
			const offset = options?.offset ?? 0;
			return { items: matching.slice(offset, offset + (options?.limit ?? 100)).map(doc => structuredClone(doc)) };
		},
		async updateDocument(_bankId: string, id: string, options: UpdateDocumentOptions) {
			if (fail.update?.has(id)) throw new Error("update failed");
			updates.push({ id, options });
			const doc = docs.find(item => item.id === id);
			if (doc) {
				doc.tags = doc.tags.filter(tag => !options.removeTags?.includes(tag));
				doc.tags.push(...(options.addTags ?? []));
			}
			if (fail.lostReply?.has(id)) throw new Error("socket closed");
			return {};
		},
		async getDocument(_bankId: string, id: string) {
			const doc = docs.find(item => item.id === id);
			return doc ? structuredClone(doc) : null;
		},
	};
	return { client, updates };
}

function doc(id: string, tags: string[], metadata: Record<string, string>, memories = 2): Doc {
	return { id, tags, memory_unit_count: memories, document_metadata: metadata };
}

/** A directory's tag after the move by its last name, its root the directory itself. */
function byName(directory: string): { tag: string; root: string } {
	return { tag: `project:${path.basename(directory)}`, root: directory };
}

function move(overrides: Partial<ProjectMemoryMove> = {}): ProjectMemoryMove {
	return {
		bankId: "omp",
		from: ["/src/app"],
		to: "/src/web",
		knownRoots: new Map(),
		keys: new Map([["key-app", { tag: "project:app", root: "/src/app" }]]),
		oldTags: new Set(["project:app"]),
		sessions: new Map([["s1", { tag: "project:app", root: "/src/app" }]]),
		scopeAfter: byName,
		...overrides,
	};
}

describe("moveProjectMemories", () => {
	it("retags the moved folder's documents and leaves another folder with the same name alone", async () => {
		const docs = [
			doc("by-key", ["project:app", "team:x"], { session_id: "fresh-id", project_key: "key-app" }),
			doc("legacy", ["project:app"], { session_id: "s1" }),
			// Same name, other machine or folder: its key is not one of the moved folder's.
			doc("other-key", ["project:app"], { session_id: "s1", project_key: "key-elsewhere" }),
			doc("other-legacy", ["project:app"], { session_id: "s9" }),
		];
		const { client } = fakeBank(docs);

		const result = await moveProjectMemories(client, move());

		expect(Object.fromEntries(docs.map(item => [item.id, item.tags]))).toEqual({
			"by-key": ["team:x", "project:web"],
			legacy: ["project:web"],
			"other-key": ["project:app"],
			"other-legacy": ["project:app"],
		});
		expect(result).toEqual({
			moved: [{ from: "project:app", to: "project:web", documents: 2, memories: 4 }],
			failed: [],
			unscanned: [],
			roots: [
				{ id: "by-key", root: "/src/web" },
				{ id: "legacy", root: "/src/web" },
			],
			unsettled: false,
		});
	});

	it("reads every page before it retags, so removing the old tag skips nothing", async () => {
		const docs = Array.from({ length: 250 }, (_, i) => doc(`d${i}`, ["project:app"], { project_key: "key-app" }, 1));
		const { client, updates } = fakeBank(docs);

		const result = await moveProjectMemories(client, move());

		expect(updates).toHaveLength(250);
		expect(docs.every(item => item.tags[0] === "project:web")).toBe(true);
		expect(result.moved).toEqual([{ from: "project:app", to: "project:web", documents: 250, memories: 250 }]);
	});

	it("keeps the tag of a repository inside a moved workspace and records its new root", async () => {
		const docs = [doc("inner", ["project:lib"], { project_key: "key-lib" })];
		const { client, updates } = fakeBank(docs);

		const result = await moveProjectMemories(
			client,
			move({
				keys: new Map([["key-lib", { tag: "project:lib", root: "/src/app/lib" }]]),
				oldTags: new Set(["project:lib"]),
			}),
		);

		expect(updates).toEqual([]);
		expect(result.roots).toEqual([{ id: "inner", root: "/src/web/lib" }]);
	});

	it("takes a document carrying two project tags under the tag that names its root", async () => {
		const docs = [doc("both", ["project:app", "project:lib"], { project_key: "key-lib" })];
		const { client } = fakeBank(docs);

		const result = await moveProjectMemories(
			client,
			move({
				keys: new Map([["key-lib", { tag: "project:lib", root: "/src/app/lib" }]]),
				oldTags: new Set(["project:app", "project:lib"]),
			}),
		);

		expect(result.roots).toEqual([{ id: "both", root: "/src/web/lib" }]);
	});

	it("follows the root an earlier move recorded, and never falls back to the old key", async () => {
		// Moved earlier from /src/old/app into repository /src/app; its key still names /src/old/app.
		const moved = fakeBank([doc("moved-in", ["project:app"], { project_key: "key-old" })]);
		await moveProjectMemories(
			moved.client,
			move({ knownRoots: new Map([["moved-in", { root: "/src/app" }]]), keys: new Map() }),
		);
		expect(moved.updates.map(update => update.id)).toEqual(["moved-in"]);

		// Moved earlier to /src/elsewhere; a new folder at its old path must not take it back by key.
		const away = fakeBank([doc("gone", ["project:app"], { project_key: "key-app" })]);
		await moveProjectMemories(away.client, move({ knownRoots: new Map([["gone", { root: "/src/elsewhere/app" }]]) }));
		expect(away.updates).toEqual([]);
	});

	it("records every new root before it updates, and clears the pending tag of confirmed updates", async () => {
		const docs = [
			doc("a", ["project:app"], { project_key: "key-app" }),
			doc("b", ["project:app"], { project_key: "key-app" }),
		];
		const { client } = fakeBank(docs, { update: new Set(["b"]) });
		const calls: { id: string; root: string; pending?: string }[][] = [];

		const result = await moveProjectMemories(
			client,
			move({
				recordRoots: async roots => {
					calls.push(roots.map(root => ({ ...root })));
				},
			}),
		);

		expect(calls).toEqual([
			[
				{ id: "a", root: "/src/web", pending: "project:app" },
				{ id: "b", root: "/src/web", pending: "project:app" },
			],
			[{ id: "a", root: "/src/web" }],
		]);
		expect(result.roots).toEqual([
			{ id: "a", root: "/src/web" },
			{ id: "b", root: "/src/web", pending: "project:app" },
		]);
	});

	it("finds the documents an interrupted move left under the old tag on the next move", async () => {
		// The move /src/app -> /src/web recorded both roots, then stopped: "left" kept project:app;
		// "applied" got project:web, but the move ended before it could clear the pending tag.
		const docs = [
			doc("left", ["project:app"], { project_key: "key-app" }),
			doc("applied", ["project:web"], { project_key: "key-app" }),
		];
		const { client } = fakeBank(docs);

		await moveProjectMemories(
			client,
			move({
				from: ["/src/web"],
				to: "/src/site",
				knownRoots: new Map([
					["left", { root: "/src/web", pending: "project:app" }],
					["applied", { root: "/src/web", pending: "project:app" }],
				]),
				keys: new Map(),
				oldTags: new Set(["project:web"]),
				sessions: new Map(),
			}),
		);

		expect(Object.fromEntries(docs.map(item => [item.id, item.tags]))).toEqual({
			left: ["project:site"],
			applied: ["project:site"],
		});
	});

	it("ignores a legacy document of a session whose root stayed outside the moved folder", async () => {
		// Moving /src/app/sub out of repository /src/app: the session's root is the repository.
		const docs = [doc("legacy", ["project:app"], { session_id: "s1" })];
		const { client, updates } = fakeBank(docs);

		await moveProjectMemories(
			client,
			move({ from: ["/src/app/sub"], to: "/src/sub", keys: new Map(), sessions: new Map() }),
		);

		expect(updates).toEqual([]);
	});

	it("counts an update whose reply was lost once the server shows it applied", async () => {
		const docs = [doc("a", ["project:app"], { project_key: "key-app" })];
		const { client } = fakeBank(docs, { lostReply: new Set(["a"]) });

		const result = await moveProjectMemories(client, move());

		expect(result.failed).toEqual([]);
		expect(result.roots).toEqual([{ id: "a", root: "/src/web" }]);
	});

	it("reports a failed listing and a failed update without throwing", async () => {
		const listing = fakeBank([doc("a", ["project:app"], { project_key: "key-app" })], { list: true });
		expect(await moveProjectMemories(listing.client, move())).toEqual({
			moved: [],
			failed: [],
			unscanned: [{ tag: "project:app", error: "listing failed" }],
			roots: [],
			unsettled: false,
		});

		const docs = [
			doc("a", ["project:app"], { project_key: "key-app" }),
			doc("b", ["project:app"], { project_key: "key-app" }),
		];
		const update = fakeBank(docs, { update: new Set(["a"]) });
		const result = await moveProjectMemories(update.client, move());
		expect(result.failed).toEqual([{ id: "a", error: "update failed" }]);
		expect(result.moved).toEqual([{ from: "project:app", to: "project:web", documents: 1, memories: 2 }]);
	});

	it("waits for retains the server has not stored, and says when they outlast the wait", async () => {
		const docs = [doc("a", ["project:app"], { project_key: "key-app" })];
		const settling = fakeBank(docs, { retainsLeft: 2 });
		expect((await moveProjectMemories(settling.client, move({ settleMs: 5_000 }))).unsettled).toBe(false);
		expect(settling.updates.map(update => update.id)).toEqual(["a"]);

		const stuck = fakeBank([doc("b", ["project:app"], { project_key: "key-app" })], { retainsLeft: 1_000 });
		const result = await moveProjectMemories(stuck.client, move({ settleMs: 0 }));
		expect(result.unsettled).toBe(true);
		expect(result.moved).toHaveLength(1);
	});
});
