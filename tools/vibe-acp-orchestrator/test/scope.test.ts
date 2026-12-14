import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isWithin, resolveReadPath, resolveSessionRoot, resolveWritePath, ScopeError } from "../src/scope";
import { makeWorkspace, type Workspace } from "./helpers";

let ws: Workspace;
beforeEach(async () => {
	ws = await makeWorkspace();
});
afterEach(() => ws.cleanup());

describe("isWithin", () => {
	it("accepts the root and descendants, rejects siblings sharing a prefix", () => {
		expect(isWithin("/a/root", "/a/root")).toBe(true);
		expect(isWithin("/a/root", "/a/root/x/y")).toBe(true);
		expect(isWithin("/a/root", "/a/root/..foo")).toBe(true);
		expect(isWithin("/a/root", "/a/root-other")).toBe(false);
		expect(isWithin("/a/root", "/a")).toBe(false);
	});
});

describe("resolveSessionRoot", () => {
	it("returns the real cwd when it is inside the allowed root", async () => {
		await fs.mkdir(path.join(ws.root, "sub"));
		expect(await resolveSessionRoot(path.join(ws.root, "sub"), ws.root)).toBe(path.join(ws.root, "sub"));
	});

	it("rejects a cwd outside the allowed root, including through a symlink", async () => {
		await expect(resolveSessionRoot(ws.outside, ws.root)).rejects.toBeInstanceOf(ScopeError);
		await expect(resolveSessionRoot(path.join(ws.root, "escape"), ws.root)).rejects.toBeInstanceOf(ScopeError);
	});

	it("rejects relative paths and files", async () => {
		await expect(resolveSessionRoot("root", ws.base)).rejects.toBeInstanceOf(ScopeError);
		await expect(resolveSessionRoot(path.join(ws.root, "notes.txt"), ws.root)).rejects.toBeInstanceOf(ScopeError);
	});
});

describe("resolveReadPath", () => {
	it("allows files inside and refuses symlink escapes and outside paths", async () => {
		expect(await resolveReadPath(ws.root, path.join(ws.root, "notes.txt"))).toBe(path.join(ws.root, "notes.txt"));
		await expect(resolveReadPath(ws.root, path.join(ws.root, "escape", "secret.txt"))).rejects.toBeInstanceOf(
			ScopeError,
		);
		await expect(resolveReadPath(ws.root, path.join(ws.root, "..", "outside", "secret.txt"))).rejects.toBeInstanceOf(
			ScopeError,
		);
		await expect(resolveReadPath(ws.root, "notes.txt")).rejects.toBeInstanceOf(ScopeError);
	});
});

describe("resolveWritePath", () => {
	it("allows new nested files inside the workspace", async () => {
		expect(await resolveWritePath(ws.root, path.join(ws.root, "a", "b", "c.txt"))).toBe(
			path.join(ws.root, "a", "b", "c.txt"),
		);
	});

	it("refuses traversal, symlinked directories, dangling symlinks and the root itself", async () => {
		await expect(resolveWritePath(ws.root, path.join(ws.root, "..", "x.txt"))).rejects.toBeInstanceOf(ScopeError);
		await expect(resolveWritePath(ws.root, path.join(ws.root, "escape", "new.txt"))).rejects.toBeInstanceOf(
			ScopeError,
		);
		await fs.symlink(path.join(ws.outside, "missing.txt"), path.join(ws.root, "dangling"));
		await expect(resolveWritePath(ws.root, path.join(ws.root, "dangling"))).rejects.toBeInstanceOf(ScopeError);
		await expect(resolveWritePath(ws.root, ws.root)).rejects.toBeInstanceOf(ScopeError);
	});
});
