/** Regression for #15878: a symlinked transcript in a session dir must list, resume, and write like any other. */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	findSessionFiles,
	listAllSessions,
	listAllSessionsForPicker,
	listRecentSessions,
	listSessions,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { writeJsonl } from "./helpers/session-dirs-3";
import { SYMLINKS_USABLE } from "./helpers/symlink-support";

const SESSION_ID = "0198aaaa-0000-7000-8000-000000000001";
const SESSION_NAME = `2026-10-15T00-00-00-000Z_${SESSION_ID}.jsonl`;
const PREFIX = SESSION_ID.slice(0, 8);
const storage = new FileSessionStorage();

describe.skipIf(!SYMLINKS_USABLE)("a transcript that is a symlink", () => {
	let root: TempDir;
	let sessionsDir = "";
	let real = "";

	beforeEach(async () => {
		root = TempDir.createSync("omp-session-symlink-");
		sessionsDir = root.join("sessions");
		await fs.mkdir(sessionsDir);
		real = await writeJsonl(root.join("src", "transcript.jsonl"), [
			{ type: "session", version: CURRENT_SESSION_VERSION, id: SESSION_ID, timestamp: "2026-10-15", cwd: "/tmp" },
			{
				type: "message",
				id: "u0",
				parentId: null,
				timestamp: "2026-10-15",
				message: { role: "user", content: "ping", timestamp: 0 },
			},
		]);
	});

	afterEach(() => root.removeSync());

	async function linkIn(dir: string, name = SESSION_NAME): Promise<string> {
		await fs.mkdir(dir, { recursive: true });
		const link = path.join(dir, name);
		await fs.symlink(real, link);
		return link;
	}

	it("is listed, resumed from --session-dir, and found under a project bucket by id prefix", async () => {
		await linkIn(sessionsDir);
		expect((await listSessions(sessionsDir, storage)).map(session => session.id)).toEqual([SESSION_ID]);
		expect((await resolveResumableSession(SESSION_ID, "/tmp", sessionsDir))?.session.id).toBe(SESSION_ID);

		await fs.rm(path.join(sessionsDir, SESSION_NAME));
		const link = await linkIn(path.join(sessionsDir, "-Users-me-proj"));
		expect(await findSessionFiles(PREFIX, sessionsDir)).toEqual([link]);
	});

	it("is listed once when a project bucket is a symlink to another (#5385)", async () => {
		const link = await linkIn(path.join(sessionsDir, "-Users-me-real-proj"));
		await fs.symlink("-Users-me-real-proj", path.join(sessionsDir, "-Users-me-alias-proj"));

		expect((await listAllSessions(storage, sessionsDir)).map(session => session.id)).toEqual([SESSION_ID]);
		expect(await findSessionFiles(PREFIX, sessionsDir)).toEqual([link]);
		expect((await listRecentSessions({ limit: 10, sessionsRoot: sessionsDir })).map(s => s.id)).toEqual([SESSION_ID]);
	});

	it("keeps distinct hardlinks but collapses symlinks in the all-projects picker", async () => {
		const bucket = path.join(sessionsDir, "project");
		await linkIn(bucket, "alias-a.jsonl");
		await linkIn(bucket, "alias-b.jsonl");
		const hardlink = path.join(bucket, "hard.jsonl");
		await fs.link(real, hardlink);

		const listing = await listAllSessionsForPicker(storage, new Set(), sessionsDir);
		// Compare listed names, not realpaths: on macOS, realpath of a hardlink may
		// return a sibling hardlink's path (here `real`, which the aliases resolve to).
		const names = (await listing.complete).map(session => path.basename(session.path));
		expect(names).toHaveLength(2);
		expect(names).toContain("hard.jsonl");
		expect(names.filter(name => name.startsWith("alias-"))).toHaveLength(1);
	});

	it("resolves `..` in a symlink target after its directory symlink", async () => {
		const bucket = path.join(sessionsDir, "project");
		const other = path.join(sessionsDir, "other");
		const unrelatedId = "0198aaaa-0000-7000-8000-000000000002";
		await fs.mkdir(path.join(other, "sub"), { recursive: true });
		await fs.mkdir(bucket, { recursive: true });
		await fs.symlink("../other/sub", path.join(bucket, "dirlink"));
		const entry = (id: string) => [
			{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: "2026-10-15", cwd: "/tmp" },
			{
				type: "message",
				id: "u0",
				parentId: null,
				timestamp: "2026-10-15",
				message: { role: "user", content: "ping", timestamp: 0 },
			},
		];
		await writeJsonl(path.join(other, SESSION_NAME), entry(SESSION_ID));
		await writeJsonl(path.join(bucket, SESSION_NAME), entry(unrelatedId));
		const alias = path.join(bucket, "alias.jsonl");
		await fs.symlink(`dirlink/../${SESSION_NAME}`, alias);

		const listing = await listAllSessionsForPicker(storage, new Set(), sessionsDir);
		const sessions = await listing.complete;
		expect(sessions.map(session => session.id).sort()).toEqual([SESSION_ID, unrelatedId].sort());
	});

	it("keeps a symlinked transcript when its target parent disappears during resolution", async () => {
		const bucket = path.join(sessionsDir, "project");
		const target = root.join("target");
		const unrelatedId = "0198aaaa-0000-7000-8000-000000000002";
		await fs.mkdir(path.join(target, "sub"), { recursive: true });
		await fs.mkdir(bucket, { recursive: true });
		await fs.symlink(path.join(target, "sub"), path.join(bucket, "dirlink"));
		const entry = (id: string) => [
			{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: "2026-10-15", cwd: "/tmp" },
			{
				type: "message",
				id: "u0",
				parentId: null,
				timestamp: "2026-10-15",
				message: { role: "user", content: "ping", timestamp: 0 },
			},
		];
		await writeJsonl(path.join(target, SESSION_NAME), entry(SESSION_ID));
		await writeJsonl(path.join(bucket, SESSION_NAME), entry(unrelatedId));
		await fs.symlink(`dirlink/../${SESSION_NAME}`, path.join(bucket, "alias.jsonl"));

		const realRealpath = fs.realpath;
		const spy = vi.spyOn(nodeFs.promises, "realpath").mockImplementation((async (target: nodeFs.PathLike) => {
			const targetPath = String(target);
			if (targetPath.endsWith(`${path.sep}dirlink${path.sep}..`)) {
				throw Object.assign(new Error("target parent vanished"), { code: "ENOENT" });
			}
			return realRealpath(targetPath);
		}) as typeof nodeFs.promises.realpath);
		try {
			expect((await listAllSessions(storage, sessionsDir)).map(session => session.id).sort()).toEqual(
				[SESSION_ID, unrelatedId].sort(),
			);
		} finally {
			spy.mockRestore();
		}
	});

	it("does not follow a bucket symlink out of the sessions root", async () => {
		const outside = root.join("outside");
		await fs.mkdir(outside);
		await fs.copyFile(real, path.join(outside, SESSION_NAME));
		await fs.symlink(outside, path.join(sessionsDir, "alias"));

		expect(await listAllSessions(storage, sessionsDir)).toEqual([]);
		expect(await findSessionFiles(PREFIX, sessionsDir)).toEqual([]);
		expect(await listRecentSessions({ limit: 10, sessionsRoot: sessionsDir })).toEqual([]);
	});

	// A full rewrite renames a staged file over the path; left alone, that would replace the link.
	it("rewrites and appends through the link to the referent, keeping the link", async () => {
		const link = await linkIn(sessionsDir);
		storage.writeTextSync(link, `${await fs.readFile(link, "utf8")}{"type":"message","id":"a1"}\n`);
		const writer = storage.openWriter(link);
		writer.appendSync?.('{"type":"message","id":"a2"}\n');
		await writer.flush();

		expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
		expect(await fs.readFile(real, "utf8")).toMatch(/"id":"a1".*\n.*"id":"a2"/);
	});
});
