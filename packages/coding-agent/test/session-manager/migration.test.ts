import { expect, it } from "bun:test";
import type { FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { migrateSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-migrations";

const header = { type: "session", id: "sess-1", timestamp: "2025-01-01T00:00:00Z", cwd: "/tmp" };
const message = (ids: object = {}) => ({
	type: "message",
	...ids,
	timestamp: "2025-01-01T00:00:01Z",
	message: { role: "user", content: "hi", timestamp: 1 },
});

it("adds chained 8-char id/parentId to v1 entries and stamps the current version", () => {
	const entries = [header, message(), message()] as FileEntry[];
	migrateSessionEntries(entries);
	const [, first, second] = entries as Array<{ id: string; parentId: string | null }>;
	expect(entries[0]).toMatchObject({ version: 3 });
	expect(first.id).toHaveLength(8);
	expect(first.parentId).toBeNull();
	expect(second.id).toHaveLength(8);
	expect(second.parentId).toBe(first.id);
});

it("leaves already-migrated ids untouched", () => {
	const entries = [
		{ ...header, version: 2 },
		message({ id: "abc12345", parentId: null }),
		message({ id: "def67890", parentId: "abc12345" }),
	] as FileEntry[];
	migrateSessionEntries(entries);
	expect(entries.slice(1)).toMatchObject([
		{ id: "abc12345", parentId: null },
		{ id: "def67890", parentId: "abc12345" },
	]);
});
