import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	addFileDeleteFallback,
	addFileWriteFallback,
	type BoundFileDeleteFallbackHandler,
	type BoundFileWriteFallbackHandler,
	deleteFileWithFallback,
	isPermissionDeniedError,
	withFileMutationSession,
	writeFileWithFallback,
} from "@oh-my-pi/pi-coding-agent/tools/file-write-fallback";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "../helpers/rejection";

function fsError(code: string, message = `${code}: simulated`): NodeJS.ErrnoException {
	return Object.assign(new Error(message), { code });
}

const disposers: Array<() => void> = [];
const lockedDirs: string[] = [];
let temp: TempDir;
let root: string;
beforeEach(async () => {
	temp = TempDir.createSync("omp-fallback-");
	root = await fs.realpath(temp.path());
});
afterEach(async () => {
	for (const dispose of disposers.splice(0)) dispose();
	for (const dir of lockedDirs.splice(0)) await fs.chmod(dir, 0o700);
	temp.removeSync();
});

function watchWrite(handle: BoundFileWriteFallbackHandler = async () => true) {
	const spy = vi.fn(handle);
	const dispose = addFileWriteFallback(spy);
	disposers.push(dispose);
	return { spy, dispose };
}

function watchDelete(handle: BoundFileDeleteFallbackHandler = async () => true) {
	const spy = vi.fn(handle);
	disposers.push(addFileDeleteFallback(spy));
	return spy;
}

async function lock(dir: string, mode = 0o500) {
	await fs.chmod(dir, mode);
	lockedDirs.push(dir);
}

function deniedWrite(error = fsError("EACCES"), dst = path.join(root, "note.txt")) {
	const write = vi.fn(async () => {
		throw error;
	});
	return { write, pending: writeFileWithFallback(dst, "payload", { write } as never) };
}

const denial = { code: expect.stringMatching(/^(EACCES|EPERM)$/) };
const kernelModeBits = process.getuid?.() !== 0 && process.platform !== "win32";

it.each([
	[fsError("EPERM"), true],
	[fsError("EACCES"), true],
	[fsError("EROFS"), true],
	[fsError("ENOENT", "ENOENT: open '/repo/EACCES/x.txt'"), false],
	[new Error("write failed: EACCES permission denied"), true],
	[new Error("something else went wrong"), false],
	[undefined, false],
])("classifies filesystem permission errors: %s", (error, expected) => {
	expect(isPermissionDeniedError(error)).toBe(expected);
});

describe("write fallback", () => {
	it("preserves UTF-8 across a chunk boundary when creating a missing parent", async () => {
		const dst = path.join(root, "new", "note.txt");
		const content = `${"x".repeat(256 * 1024 - 1)}\u{1D400}終\n`;
		await writeFileWithFallback(dst, content, Bun.file(dst));
		expect(await fs.readFile(dst)).toEqual(Buffer.from(content));
	});

	it("sends the resolved path and session when scoped, and no session otherwise", async () => {
		const dst = path.join(root, "note.txt");
		const { spy } = watchWrite();
		await withFileMutationSession("session-a", () => deniedWrite().pending);
		await deniedWrite().pending;
		expect(
			spy.mock.calls.map(([request]) => ({
				dst: request.dst,
				content: request.content,
				sessionId: request.sessionId,
			})),
		).toEqual([
			{ dst, content: "payload", sessionId: "session-a" },
			{ dst, content: "payload", sessionId: undefined },
		]);
	});

	it("does not broker unrelated write errors", async () => {
		const { spy } = watchWrite();
		const error = fsError("EISDIR");
		await expect(deniedWrite(error).pending).rejects.toBe(error);
		expect(spy).not.toHaveBeenCalled();
	});

	it("creates a missing parent and retries an ENOENT exactly once", async () => {
		const { spy } = watchWrite();
		const parent = path.join(root, "fresh");
		const { write, pending } = deniedWrite(fsError("ENOENT"), path.join(parent, "note.txt"));
		await expect(pending).rejects.toMatchObject({ code: "ENOENT" });
		expect(write).toHaveBeenCalledTimes(2);
		expect(spy).not.toHaveBeenCalled();
		expect((await fs.stat(parent)).isDirectory()).toBe(true);
	});

	it("tries handlers in order through refusals and exceptions, stopping at success", async () => {
		const order: string[] = [];
		watchWrite(async () => {
			order.push("decline");
			return false;
		});
		watchWrite(async () => {
			order.push("throw");
			throw new Error("handler failed");
		});
		watchWrite(async () => {
			order.push("success");
			return true;
		});
		const { spy: later } = watchWrite();
		await deniedWrite().pending;
		expect(order).toEqual(["decline", "throw", "success"]);
		expect(later).not.toHaveBeenCalled();
	});

	it.each([false, true])("rethrows the original denial if the handler cannot write (throws: %s)", async throws => {
		watchWrite(async () => {
			if (throws) throw new Error("handler failed");
			return false;
		});
		const error = fsError("EACCES");
		await expect(deniedWrite(error).pending).rejects.toBe(error);
	});

	it("removes a handler when its disposer is called", async () => {
		const { spy, dispose } = watchWrite();
		await deniedWrite().pending;
		dispose();
		await expect(deniedWrite().pending).rejects.toMatchObject(denial);
		expect(spy).toHaveBeenCalledTimes(1);
	});
});

it("does not broker paths whose ancestor is a file", async () => {
	const blocker = path.join(root, "blocker");
	await Bun.write(blocker, "not a directory");
	const file = path.join(blocker, "child.txt");
	const { spy: writing } = watchWrite();
	const deleting = watchDelete();
	await expect(writeFileWithFallback(file, "payload")).rejects.toMatchObject({
		code: expect.stringMatching(/^(ENOTDIR|ENOENT|EEXIST)$/),
	});
	await expect(deleteFileWithFallback(file)).rejects.toMatchObject({
		code: process.platform === "win32" ? expect.stringMatching(/^(ENOTDIR|ENOENT)$/) : "ENOTDIR",
	});
	expect(writing).not.toHaveBeenCalled();
	expect(deleting).not.toHaveBeenCalled();
});

it("does not broker deletion of a missing file", async () => {
	const deleting = watchDelete();
	await expect(deleteFileWithFallback(path.join(root, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
	expect(deleting).not.toHaveBeenCalled();
});

// Windows lacks directory mode bits, but still denies writes to read-only files.
describe.skipIf(process.getuid?.() === 0)("write fallback through symlinks", () => {
	it.each(["file", "ancestor"])("brokers the real write destination through a symlinked %s", async component => {
		const dir = path.join(root, "locked");
		const dst = path.join(dir, "note.txt");
		await Bun.write(dst, "original\n");
		await fs.chmod(dst, 0o400);
		await lock(dir);
		const link = path.join(root, "link");
		await fs.symlink(component === "file" ? dst : dir, link);
		const { spy } = watchWrite(async () => false);
		await expect(
			writeFileWithFallback(component === "file" ? link : path.join(link, "note.txt"), "updated\n"),
		).rejects.toMatchObject(denial);
		expect(spy.mock.calls).toEqual([[expect.objectContaining({ dst })]]);
		expect(await Bun.file(dst).text()).toBe("original\n");
	});
});

describe.skipIf(!kernelModeBits)("against real kernel permissions", () => {
	let dir: string;
	beforeEach(async () => {
		dir = path.join(root, "locked");
		await fs.mkdir(dir);
	});

	it.each(["new.txt", "sub/new.txt"])("brokers a direct or recovered write denial: %s", async name => {
		await lock(dir);
		const dst = path.join(dir, name);
		const { spy } = watchWrite();
		await writeFileWithFallback(dst, "payload");
		expect(spy.mock.calls).toEqual([
			[expect.objectContaining({ dst, content: "payload", cause: expect.objectContaining(denial) })],
		]);
	});

	it("keeps the recovered denial as the cause if no handler accepts the parent mkdir", async () => {
		await lock(dir);
		watchWrite(async () => false);
		await expect(writeFileWithFallback(path.join(dir, "sub", "new.txt"), "payload")).rejects.toMatchObject({
			code: "ENOENT",
			cause: { code: "EACCES" },
		});
	});

	it("does not broker a write through a dangling link", async () => {
		const link = path.join(dir, "link");
		await fs.symlink(path.join(dir, "missing"), link);
		await lock(dir);
		const { spy } = watchWrite();
		await expect(writeFileWithFallback(link, "payload")).rejects.toMatchObject(denial);
		expect(spy).not.toHaveBeenCalled();
	});

	it("brokers an unlink but not a write when metadata is unavailable", async () => {
		const dst = path.join(dir, "note.txt");
		await Bun.write(dst, "original\n");
		await lock(dir, 0);
		const deleting = watchDelete();
		const { spy: writing } = watchWrite();
		await expect(writeFileWithFallback(dst, "payload")).rejects.toMatchObject(denial);
		expect(writing).not.toHaveBeenCalled();
		await deleteFileWithFallback(dst);
		expect(deleting.mock.calls).toEqual([[expect.objectContaining({ dst, confirmedFile: false })]]);
	});

	it.each([false, true])("brokers a confirmed file unlink (via BunFile: %s)", async viaHandle => {
		const dst = path.join(dir, "note.txt");
		await Bun.write(dst, "payload");
		await lock(dir);
		const deleting = watchDelete();
		const { spy: writing } = watchWrite();
		await withFileMutationSession("session-del", () =>
			deleteFileWithFallback(dst, viaHandle ? Bun.file(dst) : undefined),
		);
		expect(deleting.mock.calls).toEqual([
			[
				expect.objectContaining({
					dst,
					cause: expect.objectContaining(denial),
					sessionId: "session-del",
					confirmedFile: true,
				}),
			],
		]);
		expect(writing).not.toHaveBeenCalled();
	});

	it("does not broker an unlink of a confirmed directory", async () => {
		const deleting = watchDelete();
		await expect(deleteFileWithFallback(dir)).rejects.toMatchObject({
			code: expect.stringMatching(/^(EPERM|EISDIR)$/),
		});
		expect(deleting).not.toHaveBeenCalled();
		expect((await fs.lstat(dir)).isDirectory()).toBe(true);
	});

	it("resolves a symlinked ancestor and rethrows the exact denial if the unlink is refused", async () => {
		const dst = path.join(dir, "note.txt");
		await Bun.write(dst, "original\n");
		await lock(dir);
		const link = path.join(root, "link");
		await fs.symlink(dir, link);
		const deleting = watchDelete(async () => false);
		const error = await rejectionOf(deleteFileWithFallback(path.join(link, "note.txt")));
		expect(error).toMatchObject(denial);
		expect(error).toBe(deleting.mock.calls[0]?.[0].cause);
		expect(deleting.mock.calls).toEqual([[expect.objectContaining({ dst, confirmedFile: true })]]);
		expect(await Bun.file(dst).text()).toBe("original\n");
	});

	it("leaves the final symlink unresolved because unlink never follows it", async () => {
		const target = path.join(root, "target");
		await Bun.write(path.join(target, "keep.txt"), "keep me");
		const dst = path.join(dir, "link");
		await fs.symlink(target, dst);
		await lock(dir);
		const deleting = watchDelete();
		await deleteFileWithFallback(dst);
		expect(deleting.mock.calls).toEqual([[expect.objectContaining({ dst, confirmedFile: false })]]);
		expect(await Bun.file(path.join(target, "keep.txt")).text()).toBe("keep me");
	});
});
