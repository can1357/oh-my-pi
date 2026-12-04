import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { HindsightClientApi, ListDocumentsOptions, UpdateDocumentOptions } from "../src/hindsight/client";
import { moveProjectMemories, type ProjectMemoryMove } from "../src/hindsight/project-move";

interface Doc {
	id: string;
	tags: string[];
	memory_unit_count: number;
	document_metadata: Record<string, string>;
}

/** An in-memory bank whose listing pages by offset and whose updates apply `remove_tags` then `add_tags`. */
function fakeBank(docs: Doc[], fail: { list?: boolean; update?: Set<string> } = {}) {
	const updates: { id: string; options: UpdateDocumentOptions }[] = [];
	const client = {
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
			return {};
		},
	} as unknown as HindsightClientApi;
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
		oldTags: new Set(["project:app"]),
		sessions: new Map([["s1", { tag: "project:app", movedCwd: "/src/web" }]]),
		scopeAfter: byName,
		...overrides,
	};
}

describe("moveProjectMemories", () => {
	it("retags the moved folder's documents and leaves another folder with the same name alone", async () => {
		const docs = [
			doc("by-root", ["project:app", "team:x"], { session_id: "fresh-id", project_root: "/src/app" }),
			doc("legacy", ["project:app"], { session_id: "s1" }),
			doc("other-repo", ["project:app"], { session_id: "s9", project_root: "/elsewhere/app" }),
			doc("other-legacy", ["project:app"], { session_id: "s9" }),
		];
		const { client } = fakeBank(docs);

		const result = await moveProjectMemories(client, move());

		expect(Object.fromEntries(docs.map(item => [item.id, item.tags]))).toEqual({
			"by-root": ["team:x", "project:web"],
			legacy: ["project:web"],
			"other-repo": ["project:app"],
			"other-legacy": ["project:app"],
		});
		expect(result).toEqual({
			moved: [{ from: "project:app", to: "project:web", documents: 2, memories: 4 }],
			failed: [],
			unscanned: [],
			roots: [
				{ id: "by-root", root: "/src/web" },
				{ id: "legacy", root: "/src/web" },
			],
		});
	});

	it("reads every page before it retags, so removing the old tag skips nothing", async () => {
		const docs = Array.from({ length: 250 }, (_, i) =>
			doc(`d${i}`, ["project:app"], { project_root: "/src/app" }, 1),
		);
		const { client, updates } = fakeBank(docs);

		const result = await moveProjectMemories(client, move());

		expect(updates).toHaveLength(250);
		expect(docs.every(item => item.tags[0] === "project:web")).toBe(true);
		expect(result.moved).toEqual([{ from: "project:app", to: "project:web", documents: 250, memories: 250 }]);
	});

	it("keeps the tag of a repository inside a moved workspace and records its new root", async () => {
		const docs = [doc("inner", ["project:lib"], { project_root: "/src/app/lib" })];
		const { client, updates } = fakeBank(docs);

		const result = await moveProjectMemories(client, move({ oldTags: new Set(["project:lib"]) }));

		expect(updates).toEqual([]);
		expect(result.roots).toEqual([{ id: "inner", root: "/src/web/lib" }]);
	});

	it("takes a document carrying two project tags under the tag that names its root", async () => {
		const docs = [doc("both", ["project:app", "project:lib"], { project_root: "/src/app/lib" })];
		const { client } = fakeBank(docs);

		const result = await moveProjectMemories(client, move({ oldTags: new Set(["project:app", "project:lib"]) }));

		expect(result.roots).toEqual([{ id: "both", root: "/src/web/lib" }]);
	});

	it("prefers the root an earlier move recorded over the retained metadata", async () => {
		// Retained in standalone /src/old/app; an earlier move put it inside repository /src/app,
		// whose name became its tag. The metadata still names /src/old/app.
		const docs = [doc("moved-in", ["project:app"], { project_root: "/src/old/app" })];
		const { client } = fakeBank(docs);

		await moveProjectMemories(client, move({ knownRoots: new Map([["moved-in", "/src/app"]]) }));

		expect(docs[0].tags).toEqual(["project:web"]);
	});

	it.skipIf(process.platform === "win32")(
		"matches a project root recorded through a symlinked parent after the folder is gone",
		async () => {
			using dir = TempDir.createSync("@hindsight-project-move-");
			const real = await fs.realpath(dir.path());
			const link = path.join(real, "link");
			await fs.mkdir(path.join(real, "data"));
			await fs.symlink(path.join(real, "data"), link);
			const docs = [doc("linked", ["project:app"], { project_root: path.join(link, "app") })];
			const { client } = fakeBank(docs);

			await moveProjectMemories(
				client,
				move({
					from: [path.join(real, "data", "app")],
					to: path.join(real, "data", "web"),
					scopeAfter: () => ({ tag: "project:web", root: path.join(real, "data", "web") }),
				}),
			);

			expect(docs[0].tags).toEqual(["project:web"]);
		},
	);

	it("reports a failed listing and a failed update without throwing", async () => {
		const listing = fakeBank([doc("a", ["project:app"], { project_root: "/src/app" })], { list: true });
		expect(await moveProjectMemories(listing.client, move())).toEqual({
			moved: [],
			failed: [],
			unscanned: [{ tag: "project:app", error: "listing failed" }],
			roots: [],
		});

		const docs = [
			doc("a", ["project:app"], { project_root: "/src/app" }),
			doc("b", ["project:app"], { project_root: "/src/app" }),
		];
		const update = fakeBank(docs, { update: new Set(["a"]) });
		const result = await moveProjectMemories(update.client, move());
		expect(result.failed).toEqual([{ id: "a", error: "update failed" }]);
		expect(result.moved).toEqual([{ from: "project:app", to: "project:web", documents: 1, memories: 2 }]);
	});
});
