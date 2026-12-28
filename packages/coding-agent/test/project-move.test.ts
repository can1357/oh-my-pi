import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	__saveDirsForTests,
	getComposerCacheDbPath,
	getCustomSessionFilesDir,
	getHistoryDbPath,
	getSessionsDir,
	getTerminalSessionsDir,
	getTranscriptIndexDbPath,
	hashPath,
	setAgentDir,
	TempDir,
} from "@oh-my-pi/pi-utils";
import { readSessionHeaderPrefix } from "../src/session/session-header-id";
import { sessionDirForCwd } from "../src/session/session-paths";
import { RpcClient } from "../src/modes/rpc/rpc-client";
import { SESSION_LEASES_KIND } from "../src/session/move-control";
import { moveProject } from "../src/session/project-move";
import { TestDaemon } from "./fixtures/daemon-proc-harness";
import { withEnv } from "./helpers/Ucodingagen4";
import { serializeTitleSlot } from "../src/session/session-title-slot";

let temp: TempDir;
let root: string;
let agentDir: string;
let sessionRoot: string;
let source: string;
let destination: string;
let daemonDir: string;

beforeEach(async () => {
	temp = TempDir.createSync("omp-project-move-");
	root = await fs.realpath(temp.path());
	agentDir = path.join(root, "agent");
	daemonDir = path.join(root, "no-daemon");
	sessionRoot = getSessionsDir(agentDir);
	source = path.join(root, "before");
	destination = path.join(root, "longer after Ω");
	await Bun.write(path.join(source, "nested", "keep.txt"), "workspace data");
});

afterEach(async () => {
	await temp.remove();
});

function newJournal(cwd: string, id: string, body: string, extra: object = {}): string {
	const title = serializeTitleSlot({ title: "Title before the move", source: "user", updatedAt: "2026-01-01" });
	return `${title}${JSON.stringify({ type: "session", id, cwd, timestamp: "2026-01-01", ...extra })}\n${body}`;
}

function sessionFile(cwd: string, id: string): string {
	return path.join(sessionDirForCwd(cwd, sessionRoot), `session_${id}.jsonl`);
}

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../src/cli.ts"), "mv", ...args], {
		cwd: root,
		env: {
			...process.env,
			NO_COLOR: "1",
			PI_CODING_AGENT_DIR: agentDir,
			OMP_DAEMON_DIR: daemonDir,
			OMP_DAEMON_TCP: "",
		},
		stdout: "pipe",
		stderr: "pipe",
		timeout: 20_000,
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { code, stdout, stderr };
}

/**
 * Two cold CLI starts can outlast a case's default 5 s bound on a loaded machine, so a case that moves twice calls
 * `moveProject` here, with the environment `cli()` gives its child; the other cases keep `omp mv` itself covered.
 */
async function moveInProcess(from: string, to: string): Promise<string> {
	const restoreDirs = __saveDirsForTests();
	try {
		setAgentDir(agentDir);
		return await withEnv({ OMP_DAEMON_DIR: daemonDir, OMP_DAEMON_TCP: "" }, () => moveProject(from, to));
	} finally {
		restoreDirs();
	}
}

function getRow<T>(file: string, sql: string): T | null {
	using db = new Database(file, { readonly: true });
	return db.query<T, []>(sql).get();
}

test("moves nested session buckets, sidecars and history without rewriting conversation text", async () => {
	const cwd = path.join(source, "nested");
	const newCwd = path.join(destination, "nested");
	const id = crypto.randomUUID();
	const witness = `We ran this in ${cwd}`;
	const body = `${JSON.stringify({ type: "message", id: "aaaaaaaa", parentId: null, message: { role: "user", content: witness } })}\n`;
	const journal = sessionFile(cwd, id);
	const relocatedJournal = sessionFile(newCwd, id);
	const sidecar = path.join(journal.slice(0, -6), "nested", "subagent.jsonl");
	const artifact = path.join(journal.slice(0, -6), "local", "artifact.txt");
	const initial = newJournal(cwd, id, body, { additionalDirectories: [source, root] });
	await Bun.write(journal, initial);
	await Bun.write(sidecar, newJournal(source, crypto.randomUUID(), body));
	await Bun.write(artifact, witness);
	await Bun.write(
		path.join(journal.slice(0, -6), "changes.jsonl"),
		`${JSON.stringify({ type: "change", path: path.join(cwd, "keep.txt") })}\n`,
	);
	await Bun.write(
		path.join(journal.slice(0, -6), "changes.jsonl.zst"),
		Bun.zstdCompressSync(`${JSON.stringify({ type: "change", path: path.join(cwd, "older.txt") })}\n`),
	);
	const fork = sessionFile(root, crypto.randomUUID());
	await Bun.write(
		fork,
		newJournal(root, crypto.randomUUID(), body, { parentSession: journal, additionalDirectories: [cwd] }),
	);
	const unrelated = sessionFile(`${source}-neighbor`, crypto.randomUUID());
	await Bun.write(unrelated, newJournal(`${source}-neighbor`, crypto.randomUUID(), body));
	const custom = path.join(source, "custom.jsonl");
	await Bun.write(custom, newJournal(source, crypto.randomUUID(), body));
	const customMarker = path.join(getCustomSessionFilesDir(agentDir), hashPath(custom));
	await Bun.write(customMarker, custom);
	const terminal = path.join(getTerminalSessionsDir(agentDir), "test-terminal");
	await Bun.write(terminal, `${cwd}\n${journal}\nfresh\n`);
	{
		using db = new Database(getHistoryDbPath(agentDir));
		db.run("CREATE TABLE history(prompt TEXT, cwd TEXT); CREATE TABLE session_recaps(recap TEXT, cwd TEXT)");
		db.run("INSERT INTO history VALUES (?, ?), (?, ?)", [witness, cwd, witness, `${source}-neighbor`]);
		db.run("INSERT INTO session_recaps VALUES (?, ?)", [witness, cwd]);
		db.run("CREATE TABLE composer_prediction_offers (session_path TEXT NOT NULL, session_id TEXT NOT NULL)");
		db.run("INSERT INTO composer_prediction_offers VALUES (?, ?)", [journal, id]);
	}
	{
		using db = new Database(getTranscriptIndexDbPath(agentDir));
		db.run("CREATE TABLE files(id INTEGER PRIMARY KEY, path TEXT UNIQUE, cwd TEXT, indexed INTEGER)");
		db.run("INSERT INTO files VALUES (1, ?, ?, ?)", [journal, cwd, Buffer.byteLength(initial)]);
	}
	const composer = getComposerCacheDbPath(agentDir);
	await fs.mkdir(path.dirname(composer), { recursive: true });
	{
		using db = new Database(composer);
		db.run("CREATE TABLE entries(project TEXT PRIMARY KEY, value TEXT)");
		db.run("INSERT INTO entries VALUES (?, ?)", [cwd, "preferences"]);
	}

	const moved = await cli(path.basename(source), path.basename(destination));
	expect(moved).toEqual({ code: 0, stdout: `${destination}\n`, stderr: "" });
	expect(await fs.stat(source).catch(() => undefined)).toBeUndefined();
	expect(await Bun.file(path.join(newCwd, "keep.txt")).text()).toBe("workspace data");
	expect(await Bun.file(unrelated).text()).toContain(`${source}-neighbor`);
	const current = await Bun.file(relocatedJournal).bytes();
	const header = await readSessionHeaderPrefix(relocatedJournal);
	expect(header?.header).toMatchObject({ id, cwd: newCwd, additionalDirectories: [destination, root] });
	expect(Buffer.from(current.subarray(header?.end)).toString()).toBe(`\n${body}`);
	expect(Buffer.from(current.subarray(0, header?.start)).toString()).toBe(initial.slice(0, initial.indexOf("\n") + 1));
	const artifactRoot = relocatedJournal.slice(0, -6);
	expect((await readSessionHeaderPrefix(fork))?.header).toMatchObject({
		parentSession: relocatedJournal,
		additionalDirectories: [newCwd],
	});
	const archivedChanges = await Bun.zstdDecompress(
		await Bun.file(path.join(artifactRoot, "changes.jsonl.zst")).bytes(),
	);
	expect(archivedChanges.toString()).toBe(
		`${JSON.stringify({ type: "change", path: path.join(newCwd, "older.txt") })}\n`,
	);
	expect(await Bun.file(path.join(artifactRoot, "changes.jsonl")).text()).toBe(
		`${JSON.stringify({ type: "change", path: path.join(newCwd, "keep.txt") })}\n`,
	);
	expect((await readSessionHeaderPrefix(path.join(artifactRoot, "nested", "subagent.jsonl")))?.header.cwd).toBe(
		destination,
	);
	expect(await Bun.file(path.join(artifactRoot, "local", "artifact.txt")).text()).toBe(witness);
	expect(await Bun.file(terminal).text()).toBe(`${newCwd}\n${relocatedJournal}\nfresh\n`);
	const movedCustom = path.join(destination, "custom.jsonl");
	expect((await readSessionHeaderPrefix(movedCustom))?.header.cwd).toBe(destination);
	expect(await Bun.file(path.join(getCustomSessionFilesDir(agentDir), hashPath(movedCustom))).text()).toBe(
		movedCustom,
	);
	expect(await Bun.file(customMarker).exists()).toBe(false);
	expect(getRow(getHistoryDbPath(agentDir), "SELECT prompt,cwd FROM history ORDER BY rowid LIMIT 1")).toEqual({
		prompt: witness,
		cwd: newCwd,
	});
	expect(getRow(getHistoryDbPath(agentDir), "SELECT prompt,cwd FROM history ORDER BY rowid DESC LIMIT 1")).toEqual({
		prompt: witness,
		cwd: `${source}-neighbor`,
	});
	expect(getRow(getHistoryDbPath(agentDir), "SELECT recap,cwd FROM session_recaps")).toEqual({
		recap: witness,
		cwd: newCwd,
	});
	expect(getRow(getHistoryDbPath(agentDir), "SELECT session_path,session_id FROM composer_prediction_offers")).toEqual(
		{
			session_path: relocatedJournal,
			session_id: id,
		},
	);
	expect(getRow(getTranscriptIndexDbPath(agentDir), "SELECT path,cwd,indexed FROM files")).toEqual({
		path: relocatedJournal,
		cwd: newCwd,
		indexed: current.length,
	});
	expect(getRow(composer, "SELECT project,value FROM entries")).toEqual({ project: newCwd, value: "preferences" });
});

test("refuses a move when another operation holds a journal but cannot pause it", async () => {
	const id = crypto.randomUUID();
	const journal = sessionFile(source, id);
	const initial = newJournal(source, id, "");
	await Bun.write(journal, initial);
	const { daemon, conn } = await TestDaemon.start();
	daemonDir = daemon.dir;
	try {
		expect(
			await conn.request({
				op: "call",
				module: SESSION_LEASES_KIND,
				method: "claim",
				params: { profile: sessionRoot, key: `session:${id}` },
			}),
		).toEqual({ result: true });
		const result = await cli(source, destination);
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain(id);
		expect(await Bun.file(journal).text()).toBe(initial);
		expect(await Bun.file(path.join(source, "nested", "keep.txt")).text()).toBe("workspace data");
		expect(await fs.stat(destination).catch(() => undefined)).toBeUndefined();
	} finally {
		await daemon.dispose();
	}
});

test("a reachable daemon rejecting the move client is not an offline move", async () => {
	const { daemon } = await TestDaemon.start();
	daemonDir = daemon.dir;
	const token = path.join(daemonDir, "token");
	try {
		await fs.rename(token, `${token}.saved`);
		try {
			const result = await cli(source, destination);
			expect(result.code).not.toBe(0);
			expect(await Bun.file(path.join(source, "nested", "keep.txt")).text()).toBe("workspace data");
			expect(await fs.stat(destination).catch(() => undefined)).toBeUndefined();
		} finally {
			await fs.rename(`${token}.saved`, token);
		}
	} finally {
		await daemon.dispose();
	}
});

test("a live RPC host keeps its session and writes the next turn only at the moved path", async () => {
	const { daemon } = await TestDaemon.start();
	daemonDir = daemon.dir;
	const client = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures/fork-rpc-agent.ts"), source],
		cwd: source,
		env: { PI_CODING_AGENT_DIR: agentDir, OMP_DAEMON_DIR: daemonDir, OMP_DAEMON_TCP: "", PI_NO_TITLE: "1" },
	});
	try {
		await client.start();
		await client.promptAndWait("before moving");
		const before = await client.getState();
		if (!before.sessionFile) throw new Error("RPC session did not persist its first turn");
		const moved = await cli(source, destination);
		expect(moved.code, moved.stderr).toBe(0);
		await client.promptAndWait("after moving");
		const after = await client.getState();
		const file = path.join(destination, path.relative(source, before.sessionFile));
		expect(after).toMatchObject({ sessionId: before.sessionId, sessionFile: file });
		expect((await readSessionHeaderPrefix(file))?.header.cwd).toBe(destination);
		const transcript = await Bun.file(file).text();
		expect(transcript).toContain("before moving");
		expect(transcript).toContain("after moving");
		expect(await fs.stat(source).catch(() => undefined)).toBeUndefined();
	} finally {
		try {
			await client.stop();
		} finally {
			await daemon.dispose();
		}
	}
}, 30_000);

test("rolls back published session edits and database changes when a resume marker collides", async () => {
	const id = crypto.randomUUID();
	const journal = sessionFile(source, id);
	const text = newJournal(source, id, "");
	await Bun.write(journal, text);
	const custom = path.join(source, "custom.jsonl");
	await Bun.write(custom, newJournal(source, crypto.randomUUID(), ""));
	const markers = getCustomSessionFilesDir(agentDir);
	await Bun.write(path.join(markers, hashPath(custom)), custom);
	const other = path.join(markers, hashPath(path.join(destination, "custom.jsonl")));
	await Bun.write(other, "/some/other/session.jsonl");
	{
		using db = new Database(getHistoryDbPath(agentDir));
		db.run("CREATE TABLE history(prompt TEXT, cwd TEXT)");
		db.run("INSERT INTO history VALUES (?, ?)", ["keep prompt", source]);
	}

	const result = await cli(source, destination);
	expect(result.code).not.toBe(0);
	expect(result.stderr).toContain(other);
	expect(await Bun.file(journal).text()).toBe(text);
	expect(await Bun.file(sessionFile(destination, id)).exists()).toBe(false);
	expect(await Bun.file(other).text()).toBe("/some/other/session.jsonl");
	expect(getRow(getHistoryDbPath(agentDir), "SELECT prompt,cwd FROM history")).toEqual({
		prompt: "keep prompt",
		cwd: source,
	});
});

test("does not replace an existing folder or its saved session bucket", async () => {
	await Bun.write(path.join(destination, "other.txt"), "other project");
	await expect(moveInProcess(source, destination)).rejects.toThrow(`Destination already exists: ${destination}`);
	expect(await Bun.file(path.join(destination, "other.txt")).text()).toBe("other project");
	await fs.rename(destination, `${destination}.saved`);
	await Bun.write(sessionFile(source, crypto.randomUUID()), newJournal(source, crypto.randomUUID(), ""));
	const other = sessionFile(destination, crypto.randomUUID());
	await Bun.write(other, newJournal(destination, crypto.randomUUID(), ""));
	await expect(moveInProcess(source, destination)).rejects.toThrow(path.dirname(other));
	expect((await readSessionHeaderPrefix(other))?.header.cwd).toBe(destination);
	expect(await Bun.file(path.join(source, "nested", "keep.txt")).text()).toBe("workspace data");
});

test("virtual move rebases OMP state for a directory the caller already moved", async () => {
	const cwd = path.join(source, "nested");
	const newCwd = path.join(destination, "nested");
	const id = crypto.randomUUID();
	const witness = `We ran this in ${cwd}`;
	const journal = sessionFile(cwd, id);
	const relocatedJournal = sessionFile(newCwd, id);
	await Bun.write(
		journal,
		newJournal(
			cwd,
			id,
			`${JSON.stringify({ type: "message", id: "aaaaaaaa", parentId: null, message: { role: "user", content: witness } })}\n`,
		),
	);
	{
		using db = new Database(getHistoryDbPath(agentDir));
		db.run("CREATE TABLE history(prompt TEXT, cwd TEXT)");
		db.run("INSERT INTO history VALUES (?, ?)", [witness, cwd]);
	}
	const composer = getComposerCacheDbPath(agentDir);
	await fs.mkdir(path.dirname(composer), { recursive: true });
	{
		using db = new Database(composer);
		db.run("CREATE TABLE entries(project TEXT, kind TEXT, value TEXT, PRIMARY KEY (project, kind))");
		db.run("INSERT INTO entries VALUES (?, 'ui', 'source ui'), (?, 'status', 'source status'), (?, 'ui', 'own ui')", [
			source,
			source,
			destination,
		]);
	}
	// The caller already relocated the directory and ran OMP there; OMP only sees the new path.
	await fs.rename(source, destination);
	const destinationSession = sessionFile(destination, crypto.randomUUID());
	await Bun.write(destinationSession, newJournal(destination, crypto.randomUUID(), ""));
	const sourceSession = sessionFile(source, crypto.randomUUID());
	await Bun.write(sourceSession, newJournal(source, crypto.randomUUID(), ""));
	// Recorded at an earlier location of the project that no longer exists.
	const earlier = path.join(root, "earlier");
	const orphan = path.join(path.dirname(sourceSession), `session_${crypto.randomUUID()}.jsonl`);
	await Bun.write(orphan, newJournal(earlier, crypto.randomUUID(), ""));
	const moved = await cli("--virtual", source, destination);
	expect(moved).toEqual({ code: 0, stdout: `${destination}\n`, stderr: "" });
	expect(await fs.stat(source).catch(() => undefined)).toBeUndefined();
	expect(await Bun.file(path.join(newCwd, "keep.txt")).text()).toBe("workspace data");
	expect(await Bun.file(journal).exists()).toBe(false);
	expect((await readSessionHeaderPrefix(relocatedJournal))?.header.cwd).toBe(newCwd);
	expect(await fs.stat(path.dirname(sourceSession)).catch(() => undefined)).toBeUndefined();
	const merged = path.join(path.dirname(destinationSession), path.basename(sourceSession));
	expect((await readSessionHeaderPrefix(merged))?.header.cwd).toBe(destination);
	expect((await readSessionHeaderPrefix(destinationSession))?.header.cwd).toBe(destination);
	using composerDb = new Database(composer, { readonly: true });
	expect(composerDb.query("SELECT project, kind, value FROM entries ORDER BY kind").all()).toEqual([
		{ project: destination, kind: "status", value: "source status" },
		{ project: destination, kind: "ui", value: "own ui" },
	]);
	const adopted = path.join(path.dirname(destinationSession), path.basename(orphan));
	expect((await readSessionHeaderPrefix(adopted))?.header.cwd).toBe(earlier);
	expect(getRow(getHistoryDbPath(agentDir), "SELECT prompt,cwd FROM history")).toEqual({
		prompt: witness,
		cwd: newCwd,
	});
});
