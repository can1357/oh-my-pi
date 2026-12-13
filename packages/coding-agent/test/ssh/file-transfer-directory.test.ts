import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process, ShellFsFileType } from "@oh-my-pi/pi-natives";
import { type ChildProcess, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import * as connectionManager from "../../src/ssh/connection-manager";
import { listRemoteDir } from "../../src/ssh/file-transfer";
import { quotePosixArgument } from "../../src/utils/shell-quote";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";
import { rejectionOf } from "../helpers/rejection";

const target = { name: "directory-fixture", host: "fixture" };

// The fake remote is the local filesystem behind a POSIX shell.
describe.skipIf(process.platform === "win32")("SSH structured directory transport", () => {
	let dir: TempDir;
	let fixture: string;
	let onSpawn: ((child: ChildProcess) => void) | undefined;

	beforeEach(() => {
		dir = TempDir.createSync("ssh-directory-");
		fixture = dir.path();
		onSpawn = undefined;
		fakeSshTransport(
			() => fixture,
			child => onSpawn?.(child),
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await dir.remove();
	});

	it("preserves newline, whitespace and metacharacter filenames as single typed entries", async () => {
		const files = ["two words.txt", "line\nbreak.txt", "quote' #?% $.txt", ".hidden"];
		await fs.mkdir(path.join(fixture, "sub directory"));
		for (const name of files) {
			await Bun.write(path.join(fixture, name), "text\n");
		}
		await fs.symlink(path.join(fixture, "sub directory"), path.join(fixture, "link"));
		const entries = await listRemoteDir(target, fixture);
		expect(entries).toContainEqual({ name: "sub directory", fileType: ShellFsFileType.Dir });
		expect(entries).toContainEqual({ name: "link", fileType: ShellFsFileType.Symlink });
		for (const name of files) {
			expect(entries).toContainEqual({ name, fileType: ShellFsFileType.File });
		}
		expect(entries).toHaveLength(6);
	});

	it.each([
		["head -c 1048577 /dev/zero", /directory listing.*1 MiB/i],
		["printf 'file\\000unterminated'", /(?:invalid|malformed) directory/i],
		["printf 'SSH transport disconnected' >&2; exit 255", /SSH transport disconnected/],
	] as const)("rejects invalid directory responses from %s", async (command, error) => {
		vi.spyOn(connectionManager, "buildRemoteCommand").mockResolvedValue(["--fixture", command]);
		await expect(listRemoteDir(target, fixture)).rejects.toThrow(error);
	});

	it("rejects a missing directory instead of returning an empty listing", async () => {
		await expect(listRemoteDir(target, `${fixture}/missing`)).rejects.toThrow(/No such file|can't cd|cannot cd/i);
	});

	it("cancels an in-flight directory transfer without returning a partial listing", async () => {
		const controller = new AbortController();
		vi.spyOn(connectionManager, "buildRemoteCommand").mockResolvedValue(["--fixture", "sleep 30"]);
		onSpawn = () => controller.abort(new Error("directory transfer cancelled"));
		await expect(listRemoteDir(target, fixture, { signal: controller.signal })).rejects.toThrow(/cancel|abort/i);
	});

	it("rejects an aborted directory transfer while an orphaned descendant holds stdout open", async () => {
		const controller = new AbortController();
		const cancelled = new Error("directory transfer cancelled");
		const pidFile = path.join(fixture, "stdout-holder.pid");
		const spawned = Promise.withResolvers<ChildProcess>();
		onSpawn = spawned.resolve;
		vi.spyOn(connectionManager, "buildRemoteCommand").mockResolvedValue([
			"--fixture",
			`printf 'file\\000partial.txt\\000'; sleep 30 2>/dev/null & echo $! > ${quotePosixArgument(pidFile)}`,
		]);
		const outcome = listRemoteDir(target, fixture, { signal: controller.signal });
		void outcome.catch(() => {});
		let descendant: Process | null = null;
		try {
			const child = await spawned.promise;
			const exitCode = await child.exited;
			descendant = Process.fromPid(Number.parseInt(await Bun.file(pidFile).text(), 10));
			if (!descendant) throw new Error("The fixture must expose its stdout-holding descendant");
			expect(exitCode).toBe(0);

			// After root exit, tree termination cannot reach the reparented stdout holder.
			controller.abort(cancelled);
			// A real deadline: the read waits on a kernel pipe, which fake timers cannot advance.
			const error = await withTimeout(
				rejectionOf(outcome),
				2_000,
				"The directory transfer ignored the abort for 2 s while stdout stayed open",
			);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).name).toBe("AbortError");
			expect((error as Error).message).toContain(cancelled.message);
		} finally {
			if (descendant) {
				descendant.killTree(9);
				await descendant.waitForExit();
				await outcome.catch(() => {});
			}
		}
	});
});
