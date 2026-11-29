import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	InternalUrlRouter,
	parseInternalUrl,
	parseVaultUrl,
	VaultProtocolHandler,
} from "@oh-my-pi/pi-coding-agent/internal-urls";
import * as vaultProtocol from "@oh-my-pi/pi-coding-agent/internal-urls/vault-protocol";
import { $which, TempDir } from "@oh-my-pi/pi-utils";

function resourceUrl(input: string) {
	return parseInternalUrl(input);
}

function testHandler(spawn: typeof vaultProtocol.spawnObsidian, binary = "/test/obsidian"): VaultProtocolHandler {
	return new VaultProtocolHandler({
		spawnObsidian: spawn,
		resolveObsidianBinary: () => binary,
	});
}

describe("VaultProtocolHandler", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		VaultProtocolHandler.resetForTests();
		InternalUrlRouter.resetForTests();
		// vault.enabled defaults to false (opt-in); existing tests pre-date the gate and
		// assume the handler is active. Force-enable per-test; the dedicated "disabled"
		// case toggles this off via its own spy.
		vi.spyOn(vaultProtocol, "isVaultEnabled").mockReturnValue(true);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		VaultProtocolHandler.resetForTests();
		InternalUrlRouter.resetForTests();
	});

	it("parses every supported vault:// URL shape", () => {
		const cases: Record<string, string> = {
			list: "vault://",
			info: "vault://Work",
			activeFile: "vault://_/foo.md",
			folder: "vault://Work/folder/",
			fileOp: "vault://Work/foo.md?op=outline",
			vaultOp: "vault://Work?op=search&q=x",
		};
		const parsed: Record<string, vaultProtocol.ParsedVaultUrl> = {};
		for (const name in cases) {
			parsed[name] = parseVaultUrl(cases[name]);
		}

		expect(parsed).toEqual({
			list: { kind: "list-vaults", url: "vault://", params: {} },
			info: {
				kind: "vault-info",
				url: "vault://Work",
				ref: { vault: "Work", active: false, forwardVault: true, display: "Work" },
				params: {},
			},
			activeFile: {
				kind: "fs-file",
				url: "vault://_/foo.md",
				ref: { vault: null, active: true, forwardVault: false, display: "_" },
				relativePath: "foo.md",
				params: {},
			},
			folder: {
				kind: "fs-dir",
				url: "vault://Work/folder/",
				ref: { vault: "Work", active: false, forwardVault: true, display: "Work" },
				relativePath: "folder",
				params: {},
			},
			fileOp: {
				kind: "file-op",
				url: "vault://Work/foo.md?op=outline",
				ref: { vault: "Work", active: false, forwardVault: true, display: "Work" },
				relativePath: "foo.md",
				op: "outline",
				params: { op: "outline" },
			},
			vaultOp: {
				kind: "vault-op",
				url: "vault://Work?op=search&q=x",
				ref: { vault: "Work", active: false, forwardVault: true, display: "Work" },
				op: "search",
				params: { op: "search", q: "x" },
			},
		});

		expect(() => parseVaultUrl("vault://Work/foo.md?op=eval")).toThrow("Unsupported vault:// file op: eval");
		expect(() => parseVaultUrl("vault://Work?op=eval")).toThrow("Unsupported vault:// vault op: eval");
	});

	it("rejects traversal and symlink escapes for reads and write targets", async () => {
		using tmp = TempDir.createSync("@vault-protocol-");
		const tempDir = tmp.path();
		const root = path.join(tempDir, "vault");
		await fs.mkdir(root, { recursive: true });
		VaultProtocolHandler.setVaultDirectoryForTests({ Work: root });
		const handler = new VaultProtocolHandler({ resolveObsidianBinary: () => null });

		await expect(handler.resolve(resourceUrl("vault://Work/../secret.md"))).rejects.toThrow(
			"Path traversal (..) is not allowed in vault:// URLs",
		);
		await expect(handler.resolve(resourceUrl("vault://Work/%2E%2E/secret.md"))).rejects.toThrow(
			"Path traversal (..) is not allowed in vault:// URLs",
		);
		await expect(
			handler.locate(resourceUrl("vault://Work//absolute.md"), undefined, { create: true }),
		).rejects.toThrow("Absolute paths are not allowed in vault:// URLs");

		if (process.platform === "win32") return;

		const outside = path.join(tempDir, "outside");
		await fs.mkdir(outside, { recursive: true });
		await Bun.write(path.join(outside, "secret.md"), "secret");
		await fs.symlink(outside, path.join(root, "linked"));

		await expect(handler.resolve(resourceUrl("vault://Work/linked/secret.md"))).rejects.toThrow(
			"vault:// URL escapes vault root",
		);
		for (const target of ["vault://Work/linked/new.md", "vault://Work/linked/newdir/new.md"]) {
			await expect(handler.locate(resourceUrl(target), undefined, { create: true })).rejects.toThrow(
				"vault:// URL escapes vault root",
			);
		}
		await fs.symlink(path.join(outside, "victim.md"), path.join(root, "dangling.md"));
		await expect(
			handler.locate(resourceUrl("vault://Work/dangling.md"), undefined, { create: true }),
		).rejects.toThrow("dangling symlink");
	});

	it("refuses write targets that address a directory", async () => {
		using tmp = TempDir.createSync("@vault-protocol-");
		const tempDir = tmp.path();
		const root = path.join(tempDir, "vault");
		await fs.mkdir(path.join(root, "Folder"), { recursive: true });
		VaultProtocolHandler.setVaultDirectoryForTests({ Work: root });
		const handler = new VaultProtocolHandler({ resolveObsidianBinary: () => null });

		for (const target of ["vault://Work/Folder", "vault://Work/Folder/", "vault://Work/New/"]) {
			await expect(handler.locate(resourceUrl(target), undefined, { create: true })).rejects.toThrow(
				`vault:// URL must resolve to a file: ${target}`,
			);
		}
		// Reads still locate the directory.
		expect(await handler.locate(resourceUrl("vault://Work/Folder"))).toBe(
			await fs.realpath(path.join(root, "Folder")),
		);
	});

	it("reads markdown files from the cached vault root without spawning obsidian", async () => {
		using tmp = TempDir.createSync("@vault-protocol-");
		const tempDir = tmp.path();
		const root = path.join(tempDir, "vault");
		const note = path.join(root, "Folder", "note.md");
		await fs.mkdir(path.dirname(note), { recursive: true });
		await Bun.write(note, "# Note\nbody");
		VaultProtocolHandler.setVaultDirectoryForTests({ Work: root });
		const spawnSpy = vi.spyOn(vaultProtocol, "spawnObsidian").mockResolvedValue({
			stdout: "",
			stderr: "",
			exitCode: 0,
		});
		const handler = testHandler(vaultProtocol.spawnObsidian);

		const resource = await handler.resolve(resourceUrl("vault://Work/Folder/note.md"));

		expect(resource.content).toBe("# Note\nbody");
		expect(resource.contentType).toBe("text/markdown");
		expect(resource.sourcePath).toBe(await fs.realpath(note));
		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it("resolves active-vault filesystem paths from obsidian vault info output", async () => {
		using tmp = TempDir.createSync("@vault-protocol-");
		const tempDir = tmp.path();
		const root = path.join(tempDir, "active-vault");
		await fs.mkdir(root, { recursive: true });
		await Bun.write(path.join(root, "note.md"), "active note");
		const spawnSpy = vi.spyOn(vaultProtocol, "spawnObsidian").mockResolvedValue({
			stdout: `name\tObsidian\npath\t${root}\nfiles\t1\n`,
			stderr: "",
			exitCode: 0,
		});
		const handler = testHandler(vaultProtocol.spawnObsidian);

		const resource = await handler.resolve(resourceUrl("vault://_/note.md"));
		const second = await handler.resolve(resourceUrl("vault://_/note.md"));

		expect(resource.content).toBe("active note");
		expect(second.content).toBe("active note");
		expect(spawnSpy).toHaveBeenCalledTimes(1);
		expect(spawnSpy.mock.calls[0][1]).toEqual(["vault", "info", "path"]);
	});

	it("targets a named vault by prepending vault= before the vault info subcommand", async () => {
		using tmp = TempDir.createSync("@vault-protocol-");
		const tempDir = tmp.path();
		const root = path.join(tempDir, "work-vault");
		await fs.mkdir(root, { recursive: true });
		await Bun.write(path.join(root, "note.md"), "note");
		VaultProtocolHandler.setVaultDirectoryForTests({ Work: root });
		const spawnSpy = vi.spyOn(vaultProtocol, "spawnObsidian").mockResolvedValue({
			stdout: `name\tWork\npath\t${root}\n`,
			stderr: "",
			exitCode: 0,
		});
		const handler = testHandler(vaultProtocol.spawnObsidian);

		await handler.resolve(resourceUrl("vault://Work"));

		expect(spawnSpy).toHaveBeenCalledTimes(1);
		expect(spawnSpy.mock.calls[0][1]).toEqual(["vault=Work", "vault", "info"]);
	});
	it("locates create targets and existing files from the cached vault root", async () => {
		using tmp = TempDir.createSync("@vault-protocol-");
		const tempDir = tmp.path();
		const root = path.join(tempDir, "vault");
		await fs.mkdir(root, { recursive: true });
		VaultProtocolHandler.setVaultDirectoryForTests({ Work: root });
		const spawnSpy = vi.spyOn(vaultProtocol, "spawnObsidian").mockResolvedValue({
			stdout: "",
			stderr: "",
			exitCode: 0,
		});
		const handler = testHandler(vaultProtocol.spawnObsidian);

		const url = resourceUrl("vault://Work/notes/scratch.md");
		expect(await handler.locate(url)).toBeNull();
		const target = path.join(await fs.realpath(root), "notes", "scratch.md");
		expect(await handler.locate(url, undefined, { create: true })).toBe(target);
		await Bun.write(target, "new body");

		expect((await handler.resolve(url)).content).toBe("new body");
		expect(await handler.locate(url)).toBe(await fs.realpath(path.join(root, "notes", "scratch.md")));
		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it("lists folder entries as Markdown links with or without a trailing slash", async () => {
		using tmp = TempDir.createSync("@vault-protocol-");
		const root = tmp.join("vault");
		await Bun.write(path.join(root, "Folder", "note.md"), "note");
		await fs.mkdir(path.join(root, "Folder", "Sub"), { recursive: true });
		VaultProtocolHandler.setVaultDirectoryForTests({ Work: root });
		const handler = new VaultProtocolHandler({ resolveObsidianBinary: () => null });
		for (const suffix of ["", "/"]) {
			const resource = await handler.resolve(resourceUrl(`vault://Work/Folder${suffix}`));
			expect(resource.contentType).toBe("text/markdown");
			expect(resource.sourcePath).toBe(await fs.realpath(path.join(root, "Folder")));
			expect(resource.content).toContain("[note.md](vault://Work/Folder/note.md)");
			expect(resource.content).toContain("[Sub/](vault://Work/Folder/Sub/)");
		}
	});

	it("reports the documented binary-missing error for CLI-backed operations", async () => {
		const handler = new VaultProtocolHandler({ resolveObsidianBinary: () => null });

		await expect(handler.resolve(resourceUrl("vault://Work?op=search&q=plan"))).rejects.toThrow(
			/Checked PATH entry 'obsidian'.*\/Applications\/Obsidian\.app\/Contents\/MacOS\/obsidian.*https:\/\/obsidian\.md/,
		);
	});

	it("constructs exact obsidian argv for supported CLI operations", async () => {
		const spawn = vi
			.spyOn(vaultProtocol, "spawnObsidian")
			.mockResolvedValue({ stdout: "ok", stderr: "", exitCode: 0 });
		const handler = testHandler(vaultProtocol.spawnObsidian);
		const cases = [
			["/Note.md?op=outline", "outline", "path=Note.md", "format=md"],
			["/Note.md?op=backlinks", "backlinks", "path=Note.md", "counts", "format=tsv"],
			["/Note.md?op=links", "links", "path=Note.md"],
			["/Note.md?op=tags", "tags", "path=Note.md", "counts", "format=json"],
			["/Note.md?op=properties", "properties", "path=Note.md", "format=yaml"],
			["/Note.md?op=tasks", "tasks", "path=Note.md", "verbose", "format=json"],
			["/Note.md?op=wordcount", "wordcount", "path=Note.md"],
			["/Note.md?op=history", "history", "path=Note.md"],
			["/Note.md?op=base&view=Main", "base:query", "path=Note.md", "view=Main", "format=md"],
			[
				"?op=search&q=plan&path=Folder&limit=5&case",
				"search:context",
				"query=plan",
				"path=Folder",
				"limit=5",
				"case",
				"format=json",
			],
			["?op=daily", "daily:read"],
			["?op=daily-path", "daily:path"],
			["?op=tags", "tags", "counts", "format=json"],
			["?op=tag&name=%23todo", "tag", "name=#todo", "verbose"],
			["?op=tasks", "tasks", "todo", "verbose", "format=json"],
			["?op=orphans", "orphans"],
			["?op=unresolved", "unresolved", "counts", "verbose", "format=json"],
			["?op=deadends", "deadends"],
			["?op=bases", "bases"],
			["?op=bookmarks", "bookmarks", "verbose", "format=json"],
			["?op=recents", "recents"],
			["?op=templates", "templates"],
			["?op=aliases", "aliases", "verbose", "format=json"],
			["?op=properties", "properties", "counts", "format=yaml"],
			["?op=property&name=status&path=Note.md", "property:read", "name=status", "path=Note.md"],
		];
		for (const [suffix, ...argv] of cases) {
			await handler.resolve(resourceUrl(`vault://Work${suffix}`));
			expect(spawn.mock.calls.at(-1)?.[1]).toEqual(["vault=Work", ...argv]);
		}
		expect(spawn).toHaveBeenCalledTimes(cases.length);
	});

	it("surfaces obsidian stdout error text even when the CLI exits zero", async () => {
		const spawnSpy = vi.spyOn(vaultProtocol, "spawnObsidian").mockResolvedValue({
			stdout: 'Error: File "NOPE" not found.\n',
			stderr: "",
			exitCode: 0,
		});
		const handler = testHandler(vaultProtocol.spawnObsidian);

		await expect(handler.resolve(resourceUrl("vault://Work/NOPE.md?op=outline"))).rejects.toThrow(
			'vault://outline failed: Error: File "NOPE" not found.',
		);
		expect(spawnSpy).toHaveBeenCalledTimes(1);
	});

	it("surfaces obsidian stderr on non-zero exit", async () => {
		const spawnSpy = vi.spyOn(vaultProtocol, "spawnObsidian").mockResolvedValue({
			stdout: "",
			stderr: 'Error: File "NOPE" not found.\n',
			exitCode: 1,
		});
		const handler = testHandler(vaultProtocol.spawnObsidian);

		await expect(handler.resolve(resourceUrl("vault://Work/NOPE.md?op=outline"))).rejects.toThrow(
			'vault://outline failed: Error: File "NOPE" not found.',
		);
		expect(spawnSpy).toHaveBeenCalledTimes(1);
	});

	it("aborts an in-flight spawn when the AbortSignal is cancelled", async () => {
		const sleep = $which("sleep");
		if (!sleep) return;
		const controller = new AbortController();
		const promise = vaultProtocol.spawnObsidian(sleep, ["10"], controller.signal, 30_000);

		await Bun.sleep(20);
		controller.abort();

		await expect(promise).rejects.toThrow("obsidian command cancelled");
	});

	it("does not forward vault= for active or empty-host sentinel CLI URLs", async () => {
		const calls: string[][] = [];
		const spawnSpy = vi.spyOn(vaultProtocol, "spawnObsidian").mockImplementation(async (_bin, args) => {
			calls.push(args);
			return { stdout: "ok", stderr: "", exitCode: 0 };
		});
		const handler = testHandler(vaultProtocol.spawnObsidian);

		await handler.resolve(resourceUrl("vault://_?op=search&q=plan"));
		await handler.resolve(resourceUrl("vault://?op=search&q=plan"));

		expect(calls).toEqual([
			["search:context", "query=plan", "format=json"],
			["search:context", "query=plan", "format=json"],
		]);
		expect(spawnSpy).toHaveBeenCalledTimes(2);
	});

	it("marks plain vault file resources editable through the router", async () => {
		using tmp = TempDir.createSync("@vault-protocol-");
		const tempDir = tmp.path();
		const root = path.join(tempDir, "vault");
		await fs.mkdir(root, { recursive: true });
		await Bun.write(path.join(root, "scratch.md"), "body");
		VaultProtocolHandler.setVaultDirectoryForTests({ Work: root });

		const resource = await InternalUrlRouter.instance().resolve("vault://Work/scratch.md");

		expect(resource.content).toBe("body");
		expect(resource.immutable).toBe(false);
	});

	it("refuses resolve and locate when vault.enabled is false", async () => {
		vi.spyOn(vaultProtocol, "isVaultEnabled").mockReturnValue(false);
		const handler = testHandler(vaultProtocol.spawnObsidian);

		await expect(handler.resolve(resourceUrl("vault://Work/foo.md"))).rejects.toThrow(
			vaultProtocol.VaultDisabledError,
		);
		await expect(handler.locate(resourceUrl("vault://Work/foo.md"), undefined, { create: true })).rejects.toThrow(
			vaultProtocol.VaultDisabledError,
		);
	});

	it("reports hasObsidian() as false when the gate is off, even if the binary is on disk", () => {
		// hasObsidian gates the vault:// promptDoc in the system prompt's Internal URLs list.
		// Disabling the gate MUST hide vault:// from the prompt regardless of binary presence.
		vi.spyOn(vaultProtocol, "isVaultEnabled").mockReturnValue(false);
		vi.spyOn(vaultProtocol, "resolveObsidianBinary").mockReturnValue("/test/obsidian");

		expect(vaultProtocol.hasObsidian()).toBe(false);
	});

	it("reports hasObsidian() as true only when both the gate is on and the binary exists", () => {
		vi.spyOn(vaultProtocol, "isVaultEnabled").mockReturnValue(true);
		vi.spyOn(vaultProtocol, "resolveObsidianBinary").mockReturnValue("/test/obsidian");
		expect(vaultProtocol.hasObsidian()).toBe(true);

		vi.spyOn(vaultProtocol, "resolveObsidianBinary").mockReturnValue(null);
		expect(vaultProtocol.hasObsidian()).toBe(false);
	});

	it("resolves and locates the same vault root file to one spelling", async () => {
		// On Windows hosts whose TEMP/profile is an 8.3 short-name alias, a vault
		// root can have two absolute-path spellings; the read and the edit/write
		// target must agree on one.
		using tmp = TempDir.createSync("@vault-protocol-");
		const tempDir = tmp.path();
		const root = path.join(tempDir, "vault");
		const note = path.join(root, "Folder", "note.md");
		await fs.mkdir(path.dirname(note), { recursive: true });
		await fs.writeFile(note, "# Note\nbody");
		VaultProtocolHandler.setVaultDirectoryForTests({ Work: root });

		const handler = new VaultProtocolHandler({ resolveObsidianBinary: () => null });
		const resource = await handler.resolve(resourceUrl("vault://Work/Folder/note.md"));

		// os.tmpdir() is short-name on some Windows setups; whatever the
		// spelling of `root`, both paths must agree on the same file.
		expect(resource.sourcePath).toBeString();
		expect(await handler.locate(resourceUrl("vault://Work/Folder/note.md"))).toBe(resource.sourcePath ?? null);
	});
});
