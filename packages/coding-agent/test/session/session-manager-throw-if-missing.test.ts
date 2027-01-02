import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

it("SessionManager.open with throwIfMissing fails closed on missing or empty files, without writing", async () => {
	await using root = await TempDir.create("pi-open-throw-missing-");
	const missing = path.join(root.path(), "missing.jsonl");
	const empty = path.join(root.path(), "empty.jsonl");
	await Bun.write(empty, "");
	const open = (file: string) => SessionManager.open(file, undefined, undefined, { throwIfMissing: true });
	await expect(open(missing)).rejects.toThrow(/ENOENT/);
	expect(await Bun.file(missing).exists()).toBe(false);
	const gone = path.join(root.path(), "gone");
	await expect(open(path.join(gone, "session.jsonl"))).rejects.toThrow(/ENOENT/);
	expect(await fs.exists(gone)).toBe(false);
	await expect(open(empty)).rejects.toThrow(/holds no entries/);
	expect(await Bun.file(empty).text()).toBe("");
});

it("SessionManager.open still mints at a missing path without the flag, keeping --session working", async () => {
	await using root = await TempDir.create("pi-open-mint-default-");
	const fresh = path.join(root.path(), "fresh.jsonl");
	const manager = await SessionManager.open(fresh, undefined, undefined, { initialCwd: root.path() });
	expect(manager.getSessionFile()).toBe(path.resolve(fresh));
	expect(await Bun.file(fresh).exists()).toBe(true);
	await manager.close();
});
