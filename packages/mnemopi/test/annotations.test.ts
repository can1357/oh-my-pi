import { expect, it } from "bun:test";
import {
	AnnotationStore,
	addAnnotation,
	filterCleanMentions,
	filterFacts,
	initAnnotations,
	queryAnnotations,
} from "@oh-my-pi/pi-mnemopi/core/annotations";
import { openDatabase } from "@oh-my-pi/pi-mnemopi/db";
import { TempDir } from "@oh-my-pi/pi-utils";
import { closing } from "./helpers/Umnemopi2";

it("deduplicates logical annotations and supports independent filters without temporal invalidation", () => {
	using store = closing(new AnnotationStore(":memory:"));
	store.add("mem-1", "mentions", "Alice", "extractor", 0.8);
	store.add("mem-1", "mentions", "Alice", "other", 0.1);
	store.add("mem-1", "fact", "Alice");
	store.addMany("mem-1", "mentions", ["Alice", "Bob", "", "  "]);
	store.add("mem-2", "mentions", "Alice");

	expect(store.queryByMemory("mem-1")).toHaveLength(3);
	expect(store.queryByMemory("mem-1", "mentions").map(row => row.value)).toEqual(["Alice", "Bob"]);
	expect(store.queryByMemory("mem-1", "fact").map(row => row.value)).toEqual(["Alice"]);
	expect(new Set(store.queryByKind("mentions", { value: "Alice" }).map(row => row.memory_id))).toEqual(
		new Set(["mem-1", "mem-2"]),
	);
	expect(new Set(store.queryByKind("mentions", { memory_id: "mem-1" }).map(row => row.value))).toEqual(
		new Set(["Alice", "Bob"]),
	);
	expect(store.getDistinctValues("mentions")).toEqual(["Alice", "Bob"]);
	const [row] = store.exportAll();
	expect(row).not.toHaveProperty("valid_from");
	expect(row).not.toHaveProperty("valid_until");
});

it("filters noisy mentions and short facts", () => {
	expect(filterFacts(["short", "This fact is long enough"])).toEqual(["This fact is long enough"]);
	expect(filterCleanMentions([{ value: "Alice" }, { value: "assistant" }, { value: "Project Alice" }])).toEqual([
		{ value: "Alice" },
	]);
});

it("imports exports idempotently when IDs already exist", () => {
	using src = closing(new AnnotationStore(":memory:"));
	using dst = closing(new AnnotationStore(":memory:"));
	src.add("mem-1", "mentions", "Alice", "extraction", 0.8);
	src.add("mem-1", "mentions", "Bob");
	const exported = src.exportAll();
	const counts = { overwritten: 0, imported_renumbered: 0 };
	expect(dst.importAll(exported)).toEqual({ ...counts, inserted: 2, skipped: 0 });
	expect(dst.importAll(exported)).toEqual({ ...counts, inserted: 0, skipped: 2 });
	expect(dst.exportAll()).toEqual(exported);
});

it("shares saved annotations across direct SQLite writes and convenience calls", () => {
	using root = TempDir.createSync();
	const path = root.join("annotations.db");
	initAnnotations(path);
	using db = closing(openDatabase(path));
	const store = new AnnotationStore({ conn: db });
	store.add("mem-1", "has_source", "custom-tool");
	addAnnotation("mem-1", "occurred_on", "2026-05-30", "test", 1, path);
	expect(queryAnnotations("mem-1", "has_source", undefined, path).map(row => row.value)).toEqual(["custom-tool"]);
	expect(db.query("SELECT value FROM annotations WHERE memory_id = 'mem-1' AND kind = 'occurred_on'").all()).toEqual([
		{ value: "2026-05-30" },
	]);
});
