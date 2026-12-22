import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import type { ToolSession } from "../src/tools";
import { WriteTool } from "../src/tools/write";
import * as piUtils from "@oh-my-pi/pi-utils";
import { encodeArchive, openArchive, readArchiveEntries, writeArchive } from "@oh-my-pi/pi-utils/ar";

const workerScript = path.join(import.meta.dir, "fixtures", "archive-write-worker.ts");
const padding = "x".repeat(8 * 1024 * 1024);
let tmp: piUtils.TempDir;
let root: string;

beforeEach(() => {
	tmp = piUtils.TempDir.createSync("omp-archive-write-race-");
	root = tmp.path();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await tmp.remove();
});

async function assertBothMembers(archive: string): Promise<void> {
	const entries = await readArchiveEntries({ path: archive, format: "tar" });
	for (const name of ["a", "b"]) {
		expect(await new Response(entries.get(`${name}.txt`)).text()).toBe(`new ${name}`);
	}
}

function createSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => cwd,
		allocateOutputArtifact: async () => ({ id: "1", path: path.join(cwd, "output.log") }),
	};
}

async function runIndependentWriters(...archives: [string, string]): Promise<void> {
	const workers = archives.map((archive, i) =>
		Bun.spawn([process.execPath, workerScript, archive, "ab"[i]], { stdin: "pipe", stdout: "pipe", stderr: "pipe" }),
	);
	try {
		const decoder = new TextDecoder();
		const readers = workers.map(worker => worker.stdout.getReader());
		for (const reader of readers) expect(decoder.decode((await reader.read()).value)).toBe("ready\n");
		for (const worker of workers) {
			worker.stdin.write("go\n");
			worker.stdin.end();
		}
		for (const [index, worker] of workers.entries()) {
			let stdout = "";
			for (let next = await readers[index].read(); !next.done; next = await readers[index].read()) {
				stdout += decoder.decode(next.value);
			}
			const [exit, error] = await Promise.all([worker.exited, new Response(worker.stderr).text()]);
			expect({ exit, stdout, error }).toEqual({ exit: 0, stdout: "success\n", error: "" });
		}
	} finally {
		for (const worker of workers) worker.kill();
	}
}

const archivePath = () => path.join(root, "bundle.tar");
const seed = (archive: string) =>
	writeArchive(archive, "tar", [
		["a.txt", "old a"],
		["b.txt", "old b"],
		["padding", padding],
	]);

describe("archive member write to an existing archive", () => {
	it("keeps the archive's permissions and its other members' modes", async () => {
		const archive = path.join(root, "private.zip");
		const bytes = Buffer.from(await encodeArchive("zip", [["run.sh", "script"]]));
		// Unix mode in the central record's external attributes.
		bytes.writeUInt32LE((0o100755 << 16) >>> 0, bytes.indexOf("PK\x01\x02") + 38);
		await fs.writeFile(archive, bytes);
		await fs.chmod(archive, 0o600);

		await new WriteTool(createSession(root)).execute("add", { path: `${archive}:new.txt`, content: "new" });

		const reader = await openArchive(archive);
		expect(reader.getNode("run.sh")?.mode).toBe(0o100755);
		expect(await new Response((await reader.readFile("new.txt")).bytes).text()).toBe("new");
		if (process.platform !== "win32") expect((await fs.stat(archive)).mode & 0o777).toBe(0o600);
		expect((await fs.readdir(root)).filter(name => name.includes(".tmp-"))).toEqual([]);
	});
});

describe("concurrent archive member writes", () => {
	it.each<[string, () => Promise<[string, string]>]>([
		[
			"an existing archive",
			async () => {
				await seed(archivePath());
				return [archivePath(), archivePath()];
			},
		],
		["a missing archive", async () => [path.join(root, "new", "bundle.tar"), path.join(root, "new", "bundle.tar")]],
		[
			"an archive reached through a directory symlink",
			async () => {
				await seed(archivePath());
				if (process.platform === "win32") return [archivePath(), archivePath()];
				await fs.symlink(root, path.join(root, "alias"), "dir");
				return [archivePath(), path.join(root, "alias", "bundle.tar")];
			},
		],
	])("preserves both updates from independent processes on %s", async (_label, prepare) => {
		const [archive, alias] = await prepare();
		await runIndependentWriters(archive, alias);
		await assertBothMembers(archive);
	});

	it("serializes distinct WriteTool instances in one process", async () => {
		const archive = archivePath();
		await seed(archive);
		const session = createSession(root);
		await Promise.all(
			["a", "b"].map(name =>
				new WriteTool(session).execute(name, { path: `${archive}:${name}.txt`, content: `new ${name}` }),
			),
		);
		await assertBothMembers(archive);
	});

	it("does not publish a canceled write after a contended lock is released", async () => {
		const archive = path.join(root, "bundle.tar");
		await writeArchive(archive, "tar", [["a.txt", "original"]]);
		const lock = await piUtils.acquireFileLock(archive);
		const entered = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		const withFileLock = piUtils.withFileLock;
		vi.spyOn(piUtils, "withFileLock").mockImplementation(async (filePath, fn, options) => {
			entered.resolve();
			try {
				return await withFileLock(filePath, fn, options);
			} finally {
				finished.resolve();
			}
		});
		try {
			const controller = new AbortController();
			const pending = new WriteTool(createSession(root)).execute(
				"canceled",
				{ path: `${archive}:a.txt`, content: "canceled" },
				controller.signal,
			);
			await entered.promise;
			controller.abort();
			await expect(pending).rejects.toThrow();
		} finally {
			lock.release();
		}
		// The real lock attempt must settle before checking disk: untilAborted
		// rejects its caller before an uncanceled waiter would stop running.
		await finished.promise;
		const entries = await readArchiveEntries({ path: archive, format: "tar" });
		expect(await new Response(entries.get("a.txt")).text()).toBe("original");
	});
});
