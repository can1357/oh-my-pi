import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	InternalUrlRouter,
	type LocalProtocolOptions,
	resolveLocalRoot,
} from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { executeShell, ShellFsFileType, ShellFsOp } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const READ = { read: true, write: false, append: false, truncate: false, create: false, createNew: false };
const CREATE = { read: false, write: true, append: false, truncate: true, create: true, createNew: false };

let tmp: TempDir;
let tempDir: string;
let localOptions: LocalProtocolOptions;
let localRoot: string;

function shellFs(tier: "read" | "write" | "exec" = "exec"): InternalUrlFilesystem {
	return new InternalUrlFilesystem({ context: { localProtocolOptions: localOptions }, tier });
}

/**
 * Create `link` holding the literal `target`, as the native shell's `ln -s` does.
 * Node's `fs.symlink` rewrites `/` to `\` in the target on Windows, mangling a URL.
 */
async function nativeSymlink(target: string, link: string): Promise<void> {
	const result = await executeShell({
		command: `ln -s '${target}' '${path.basename(link)}'`,
		cwd: path.dirname(link),
	});
	if (result.exitCode !== 0) throw new Error(`ln -s ${target} ${link} exited ${result.exitCode}`);
}

beforeEach(async () => {
	tmp = TempDir.createSync("url-fs-");
	tempDir = await fs.realpath(tmp.path());
	localOptions = { getArtifactsDir: () => tempDir, getSessionId: () => "session" };
	localRoot = resolveLocalRoot(localOptions);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await tmp.remove();
});

function openUrl(url: string, open = READ) {
	return shellFs().handle({ op: ShellFsOp.Open, path: url, open });
}

async function ompDocumentUrl(filesystem: InternalUrlFilesystem) {
	const listing = await filesystem.handle({ op: ShellFsOp.ReadDir, path: "omp://" });
	const entry = listing.entries?.find(item => item.fileType === ShellFsFileType.File);
	if (!entry) throw new Error("omp:// listed no documents");
	return `omp://${entry.name}`;
}

describe("InternalUrlFilesystem snapshot virtual cache", () => {
	it("reuses rendered git nodes between metadata and reads, with exact byte lengths and per-filesystem isolation", async () => {
		await $`git init -q -b main`.cwd(tempDir).quiet();
		await Bun.write(path.join(tempDir, "plain.txt"), "éclair\n");
		await Bun.write(path.join(tempDir, "bom.txt"), "\uFEFF你好\n");
		await Bun.write(path.join(tempDir, "empty.txt"), "");
		await $`git add plain.txt bom.txt empty.txt`.cwd(tempDir).quiet();
		// Stage a symlink blob directly, including on platforms that cannot create host symlinks.
		const target = (await $`printf 'plain.txt' | git hash-object -w --stdin`.cwd(tempDir).quiet()).text().trim();
		await $`git update-index --add --cacheinfo ${`120000,${target},link`}`.cwd(tempDir).quiet();
		await $`git -c user.name=Test -c user.email=test@example.com commit -qm fixture`.cwd(tempDir).quiet();
		const context = { cwd: tempDir, snapshot: true };
		const filesystem = new InternalUrlFilesystem({ context, tier: "read" });
		const resolve = vi.spyOn(InternalUrlRouter.instance(), "resolve");
		const files = {
			"plain.txt": "éclair\n",
			"bom.txt": "你好\n",
			"empty.txt": "",
			link: "Symlink at link (HEAD) -> plain.txt",
		};
		for (const [name, content] of Object.entries(files)) {
			const url = `git://show/HEAD:${name}`;
			const bytes = Buffer.from(content);
			const metadata = await filesystem.handle({ op: ShellFsOp.Metadata, path: url });
			expect(metadata.metadata).toEqual({ fileType: ShellFsFileType.File, size: bytes.length, mode: 0o444 });
			const opened = await filesystem.handle({ op: ShellFsOp.Open, path: url, open: READ });
			if (opened.handle === undefined) throw new Error(`open ${url} failed: ${opened.error?.message}`);
			const read = await filesystem.handle({
				op: ShellFsOp.Read,
				handle: opened.handle,
				offset: 0n,
				length: Number(metadata.metadata!.size),
			});
			expect(Buffer.from(read.data ?? [])).toEqual(bytes);
			await filesystem.handle({ op: ShellFsOp.Close, handle: opened.handle });
		}
		for (let i = 0; i < 2; i++) {
			const directory = await filesystem.handle({ op: ShellFsOp.Metadata, path: "git://show/HEAD:" });
			expect(directory.metadata).toEqual({ fileType: ShellFsFileType.Dir, size: 0, mode: 0o555 });
		}
		expect(resolve).toHaveBeenCalledTimes(5);
		const other = new InternalUrlFilesystem({ context, tier: "read" });
		await other.handle({ op: ShellFsOp.Metadata, path: "git://show/HEAD:plain.txt" });
		expect(resolve).toHaveBeenCalledTimes(6);

		const status = "git://status";
		const clean = await filesystem.handle({ op: ShellFsOp.Metadata, path: status });
		await Bun.write(path.join(tempDir, "untracked.txt"), "change");
		const dirty = await filesystem.handle({ op: ShellFsOp.Metadata, path: status });
		expect(dirty.metadata?.size).toBeGreaterThan(clean.metadata!.size);
		expect(resolve).toHaveBeenCalledTimes(8);
	});

	it("reads updated HEAD metadata and bytes in the same live filesystem after a commit", async () => {
		await $`git init -q -b main`.cwd(tempDir).quiet();
		const filesystem = new InternalUrlFilesystem({ context: { cwd: tempDir }, tier: "read" });
		const url = "git://show/HEAD:README.md";
		for (const content of ["initial\n", "updated commit content\n"]) {
			await Bun.write(path.join(tempDir, "README.md"), content);
			await $`git add README.md`.cwd(tempDir).quiet();
			await $`git -c user.name=Test -c user.email=test@example.com commit -qm update`.cwd(tempDir).quiet();
			const metadata = await filesystem.handle({ op: ShellFsOp.Metadata, path: url });
			expect(metadata.metadata).toEqual({
				fileType: ShellFsFileType.File,
				size: Buffer.byteLength(content),
				mode: 0o444,
			});
			const opened = await filesystem.handle({ op: ShellFsOp.Open, path: url, open: READ });
			if (opened.handle === undefined) throw new Error(`open ${url} failed: ${opened.error?.message}`);
			const read = await filesystem.handle({ op: ShellFsOp.Read, handle: opened.handle, offset: 0n, length: 1024 });
			expect(Buffer.from(read.data ?? []).toString("utf-8")).toBe(content);
			await filesystem.handle({ op: ShellFsOp.Close, handle: opened.handle });
		}
	});

	it("resolves changing read-only resources on every snapshot read unless explicitly cacheable", async () => {
		const handler = InternalUrlRouter.instance().getHandler("security");
		if (!handler) throw new Error("security:// handler is missing");
		const url = "security://scans";
		const resolve = vi
			.spyOn(handler, "resolve")
			.mockResolvedValueOnce({ url, content: "initial scan", contentType: "text/plain", immutable: true })
			.mockResolvedValueOnce({ url, content: "updated scan", contentType: "text/plain", immutable: true });
		const filesystem = new InternalUrlFilesystem({ context: { snapshot: true }, tier: "read" });
		expect(Buffer.from(await filesystem.readPrefix(url, 64)).toString()).toBe("initial scan");
		expect(Buffer.from(await filesystem.readPrefix(url, 64)).toString()).toBe("updated scan");
		expect(resolve).toHaveBeenCalledTimes(2);
	});

	it("isolates cached snapshot bytes from mutations to prefix and handle reads", async () => {
		const bytes = Buffer.from([0x41, 0xff, 0x42]);
		const resolve = vi.spyOn(InternalUrlRouter.instance(), "resolve").mockImplementation(async url => ({
			url,
			content: Buffer.from(bytes),
			contentType: "application/octet-stream",
			immutable: true,
			cacheable: true,
		}));
		const filesystem = new InternalUrlFilesystem({ context: { snapshot: true }, tier: "read" });
		const url = "git://show/HEAD:binary";
		const prefix = await filesystem.readPrefix(url, bytes.length);
		expect(Buffer.from(prefix)).toEqual(bytes);
		prefix.fill(0);
		expect(Buffer.from(await filesystem.readPrefix(url, bytes.length))).toEqual(bytes);

		const opened = await filesystem.handle({ op: ShellFsOp.Open, path: url, open: READ });
		if (opened.handle === undefined) throw new Error(`open ${url} failed: ${opened.error?.message}`);
		const read = await filesystem.handle({
			op: ShellFsOp.Read,
			handle: opened.handle,
			offset: 0n,
			length: bytes.length,
		});
		expect(Buffer.from(read.data ?? [])).toEqual(bytes);
		read.data!.fill(0);
		await filesystem.handle({ op: ShellFsOp.Close, handle: opened.handle });
		expect(Buffer.from(await filesystem.readPrefix(url, bytes.length))).toEqual(bytes);

		const reopened = await filesystem.handle({ op: ShellFsOp.Open, path: url, open: READ });
		if (reopened.handle === undefined) throw new Error(`open ${url} failed: ${reopened.error?.message}`);
		const reread = await filesystem.handle({
			op: ShellFsOp.Read,
			handle: reopened.handle,
			offset: 0n,
			length: bytes.length,
		});
		expect(Buffer.from(reread.data ?? [])).toEqual(bytes);
		await filesystem.handle({ op: ShellFsOp.Close, handle: reopened.handle });
		expect(resolve).toHaveBeenCalledTimes(1);
	});

	it("evicts least recently used nodes at the entry and byte limits and bypasses oversized nodes", async () => {
		const router = InternalUrlRouter.instance();
		const resolve = vi.spyOn(router, "resolve").mockImplementation(async url => {
			const size = url.includes("oversized") ? 16 * 1024 * 1024 + 1 : url.includes("large") ? 8 * 1024 * 1024 : 1;
			return {
				url,
				content: Buffer.alloc(size, 65),
				contentType: "application/octet-stream",
				immutable: true,
				cacheable: true,
			};
		});
		const filesystem = new InternalUrlFilesystem({ context: { snapshot: true }, tier: "read" });
		const metadata = async (name: string) => {
			const result = await filesystem.handle({ op: ShellFsOp.Metadata, path: `git://show/HEAD:${name}` });
			expect(result.error).toBeUndefined();
		};
		for (let i = 0; i < 128; i++) await metadata(`file-${i}.txt`);
		await metadata("file-0.txt");
		await metadata("file-128.txt");
		await metadata("file-0.txt");
		expect(resolve).toHaveBeenCalledTimes(129);
		await metadata("file-1.txt");
		expect(resolve).toHaveBeenCalledTimes(130);

		await metadata("large-a");
		await metadata("large-b");
		await metadata("large-a");
		await metadata("large-c");
		await metadata("large-a");
		expect(resolve).toHaveBeenCalledTimes(133);
		await metadata("large-b");
		expect(resolve).toHaveBeenCalledTimes(134);
		await metadata("oversized");
		await metadata("oversized");
		await metadata("large-a");
		expect(resolve).toHaveBeenCalledTimes(136);
	});
});

describe("InternalUrlFilesystem local://", () => {
	it("creates write targets in the session root, which exists like a mount point", async () => {
		const response = await openUrl("local://out.txt", CREATE);

		expect(response).toEqual({ local: path.join(localRoot, "out.txt") });
		expect((await fs.stat(localRoot)).isDirectory()).toBe(true);
	});

	it("addresses entry names that need percent-encoding, as the first segment and below", async () => {
		// `?` and `:` are illegal in Windows file names; the rest still needs encoding.
		const [name, encoded] =
			process.platform === "win32"
				? ["we ird #%41 a@b", "we%20ird%20%23%2541%20a@b"]
				: ["we?ird #%41 a@b:1", "we%3Fird%20%23%2541%20a@b:1"];
		await Bun.write(path.join(localRoot, name, name), "x");

		await expect(shellFs().handle({ op: ShellFsOp.Metadata, path: `local://${encoded}` })).resolves.toEqual({
			local: path.join(localRoot, name),
		});
		await expect(
			shellFs().handle({ op: ShellFsOp.RemoveFile, path: `local://${encoded}/${encoded}` }),
		).resolves.toEqual({ local: path.join(localRoot, name, name) });
	});

	it("reports a missing file as ENOENT instead of creating it", async () => {
		const response = await openUrl("local://missing.txt");

		expect(response.error?.code).toBe("ENOENT");
		await expect(fs.stat(path.join(localRoot, "missing.txt"))).rejects.toThrow();
	});

	it("keeps an existing entry whose name ends like a read selector", async () => {
		// `:` is illegal in Windows file names.
		if (process.platform === "win32") return;
		await Bun.write(path.join(localRoot, "notes.md"), "one\ntwo\n");
		await Bun.write(path.join(localRoot, "notes.md:1"), "literal\n");

		await expect(openUrl("local://notes.md:1")).resolves.toEqual({
			local: path.join(localRoot, "notes.md:1"),
		});
	});

	it("follows a symlink whose literal target is a URL while readlink keeps the link itself", async () => {
		await Bun.write(path.join(localRoot, "source.txt"), "source\n");
		const link = await shellFs().handle({
			op: ShellFsOp.Symlink,
			path: "local://link",
			target: "local://source.txt",
		});
		expect(link).toEqual({ local: path.join(localRoot, "link") });
		// What the native side does with that redirect: the link stores the URL verbatim.
		await nativeSymlink("local://source.txt", path.join(localRoot, "link"));

		await expect(openUrl("local://link")).resolves.toEqual({
			local: path.join(localRoot, "source.txt"),
		});
		await expect(shellFs().handle({ op: ShellFsOp.ReadLink, path: "local://link" })).resolves.toEqual({
			local: path.join(localRoot, "link"),
		});
		await expect(shellFs().handle({ op: ShellFsOp.Canonicalize, path: "local://link" })).resolves.toEqual({
			path: "local://source.txt",
		});
	});

	it("applies the link target's write policy when writing through a URL symlink", async () => {
		await fs.mkdir(localRoot, { recursive: true });
		await nativeSymlink("omp://README.md", path.join(localRoot, "doc"));

		const response = await openUrl("local://doc", CREATE);

		expect(response.error?.code).toBe("EROFS");
	});

	it("backs URLs onto host paths, including would-be paths of missing entries, without creating them", async () => {
		await fs.mkdir(path.join(localRoot, "dir"), { recursive: true });

		await expect(shellFs().handle({ op: ShellFsOp.BackingPath, path: "local://dir" })).resolves.toEqual({
			path: path.join(localRoot, "dir"),
		});
		await expect(shellFs().handle({ op: ShellFsOp.BackingPath, path: "local://dir/new/file.txt" })).resolves.toEqual({
			path: path.join(localRoot, "dir", "new", "file.txt"),
		});
		await expect(fs.stat(path.join(localRoot, "dir", "new"))).rejects.toThrow();
		await expect(shellFs().handle({ op: ShellFsOp.BackingPath, path: "omp://" })).resolves.toEqual({});
	});

	it("refuses renames that leave the URL namespace", async () => {
		await Bun.write(path.join(localRoot, "a.txt"), "a");

		const response = await shellFs().handle({
			op: ShellFsOp.Rename,
			path: "local://a.txt",
			target: path.join(tempDir, "a.txt"),
		});

		expect(response.error?.code).toBe("EXDEV");
	});
});

describe("InternalUrlFilesystem read selectors", () => {
	/** Bytes a command reading `url` receives, or the errno its open fails with. */
	async function readUrl(url: string): Promise<string> {
		const filesystem = shellFs();
		const opened = await filesystem.handle({ op: ShellFsOp.Open, path: url, open: READ });
		if (opened.error) return opened.error.code;
		if (opened.local !== undefined) return fs.readFile(opened.local, "utf-8");
		const handle = opened.handle;
		if (handle === undefined) throw new Error(`open ${url} returned neither a path nor a handle`);
		const read = await filesystem.handle({ op: ShellFsOp.Read, handle, offset: 0n, length: 1 << 20 });
		await filesystem.handle({ op: ShellFsOp.Close, handle });
		return Buffer.from(read.data ?? []).toString("utf-8");
	}

	beforeEach(async () => {
		await Bun.write(path.join(localRoot, "7.log"), '{"n":1}\n{"n":2}\n{"n":3}\n{"n":4}');
	});

	it("opens the backing file itself for :raw, so external programs receive its path too", async () => {
		const url = "local://7.log:raw";
		const backing = path.join(localRoot, "7.log");
		await expect(openUrl(url)).resolves.toEqual({ local: backing });
		await expect(shellFs().handle({ op: ShellFsOp.BackingPath, path: url })).resolves.toEqual({ path: backing });
	});

	it.each([
		["2", '{"n":2}\n'],
		["raw:2-3", '{"n":2}\n{"n":3}\n'],
		["2-3:raw", '{"n":2}\n{"n":3}\n'],
		["1,3", '{"n":1}\n{"n":3}\n'],
		["2+2", '{"n":2}\n{"n":3}\n'],
		["3-", '{"n":3}\n{"n":4}'],
		["-2", '{"n":3}\n{"n":4}'],
		["1,-1", '{"n":1}\n{"n":4}'],
	])("serves exact bytes and line terminators for selector %s", async (selector, expected) => {
		expect(await readUrl(`local://7.log:${selector}`)).toBe(expected);
	});

	it("reports the selected bytes as the file's size and refuses to write through a line selector", async () => {
		const filesystem = shellFs();

		await expect(filesystem.handle({ op: ShellFsOp.Metadata, path: "local://7.log:2-3" })).resolves.toEqual({
			metadata: { fileType: ShellFsFileType.File, size: 16, mode: 0o444 },
		});
		const removed = await filesystem.handle({ op: ShellFsOp.RemoveFile, path: "local://7.log:2-3" });
		expect(removed.error?.code).toBe("EROFS");
	});

	it("selects nothing past the end and keeps missing resources missing", async () => {
		expect(await readUrl("local://7.log:9-12")).toBe("");
		for (const url of ["local://404.log:raw", "local://404.log:1-2"]) {
			expect(await readUrl(url)).toBe("ENOENT");
		}
	});

	it("rejects a malformed selector instead of reading the whole resource", async () => {
		expect(await readUrl("local://7.log:0")).toBe("EINVAL");
		expect(await readUrl("local://7.log:3-1")).toBe("EINVAL");
	});

	it("selects lines of local:// files and of rendered resources", async () => {
		await Bun.write(path.join(localRoot, "rows.jsonl"), "a\nb\nc\n");
		const url = await ompDocumentUrl(shellFs());
		const whole = await readUrl(url);

		expect(await readUrl("local://rows.jsonl:raw:2")).toBe("b\n");
		expect(await readUrl("local://rows.jsonl:-1")).toBe("c\n");
		expect(await readUrl(`${url}:1`)).toBe(whole.slice(0, whole.indexOf("\n") + 1));
	});
});

describe("InternalUrlFilesystem cancellation", () => {
	it("refuses new work after the run is cancelled but still serves the shell's cleanup", async () => {
		const controller = new AbortController();
		const filesystem = new InternalUrlFilesystem({
			context: { localProtocolOptions: localOptions, signal: controller.signal },
			tier: "exec",
		});
		await fs.mkdir(localRoot, { recursive: true });
		controller.abort();

		const work = await filesystem.handle({ op: ShellFsOp.Open, path: "local://t.tmp", open: CREATE });
		const cleanup = await filesystem.handle({ op: ShellFsOp.RemoveFile, path: "local://t.tmp", cleanup: true });

		expect(work.error?.code).toBe("ECANCELED");
		expect(cleanup).toEqual({ local: path.join(localRoot, "t.tmp") });
	});
});

describe("InternalUrlFilesystem policy", () => {
	it("refuses shell writes to handler-written schemes", async () => {
		const response = await openUrl("agent://Worker", CREATE);

		expect(response.error?.code).toBe("EROFS");
		expect(response.error?.message).toContain("write tool");
	});

	it("refuses schemes whose read tier exceeds the command's approval tier", async () => {
		const response = await shellFs("write").handle({ op: ShellFsOp.Metadata, path: "ssh://host/etc/hosts" });

		expect(response.error?.code).toBe("EACCES");
	});
});

describe("InternalUrlFilesystem rendered resources", () => {
	it("serves omp:// as a read-only tree whose files hold the rendered bytes", async () => {
		const filesystem = shellFs();
		const url = await ompDocumentUrl(filesystem);

		const opened = await filesystem.handle({ op: ShellFsOp.Open, path: url, open: READ });
		const handle = opened.handle;
		if (handle === undefined) throw new Error(`open ${url} returned no handle`);
		const metadata = await filesystem.handle({ op: ShellFsOp.FileMetadata, handle });
		const read = await filesystem.handle({ op: ShellFsOp.Read, handle, offset: 0n, length: 1 << 20 });
		const rendered = await filesystem.handle({ op: ShellFsOp.Open, path: url, open: CREATE });
		await filesystem.handle({ op: ShellFsOp.Close, handle });

		expect(metadata.metadata).toEqual({
			fileType: ShellFsFileType.File,
			size: read.data?.length ?? -1,
			mode: 0o444,
		});
		expect(read.data?.length).toBeGreaterThan(0);
		expect(rendered.error?.code).toBe("EROFS");
	});
});
