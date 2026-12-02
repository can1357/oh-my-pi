/**
 * A debug report bundles the current session's transcript and its subagents'
 * transcripts. Under `session.storage: sql` those transcripts are rows and the
 * session's artifacts directory holds only tool artifacts, so the bundle must
 * read the transcripts through the session storage and the artifacts from
 * disk.
 */
import { SQL } from "bun";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createReportBundle } from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { getConfigRootDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalXdgStateHome = process.env.XDG_STATE_HOME;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");
const previous = defaultSessionStorage();
const clients: SQL[] = [];
let cleanupRoot: string | undefined;

afterEach(async () => {
	setDefaultSessionStorage(previous);
	for (const client of clients.splice(0)) await client.end();
	if (originalXdgStateHome === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = originalXdgStateHome;
	if (originalAgentDir) {
		setAgentDir(originalAgentDir);
	} else {
		setAgentDir(fallbackAgentDir);
		delete process.env.PI_CODING_AGENT_DIR;
	}
	if (cleanupRoot) {
		await removeWithRetries(cleanupRoot);
		cleanupRoot = undefined;
	}
});

const backends: Array<[string, () => Promise<SessionStorage>]> = [
	["file", async () => new FileSessionStorage()],
	["sql", openSql],
];

async function openSql(): Promise<SessionStorage> {
	const client = new SQL("sqlite::memory:");
	clients.push(client);
	return SqlSessionStorage.create({ client });
}

/** A temp root whose state dir receives the report archive. */
async function reportRoot(): Promise<string> {
	cleanupRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-report-storage-"));
	const xdgStateHome = path.join(cleanupRoot, "state");
	await fs.mkdir(path.join(xdgStateHome, "omp"), { recursive: true });
	process.env.XDG_STATE_HOME = xdgStateHome;
	setAgentDir(fallbackAgentDir);
	return cleanupRoot;
}

async function archiveTexts(archivePath: string): Promise<Map<string, string>> {
	const members = await new Bun.Archive(await Bun.file(archivePath).bytes()).files();
	const texts = new Map<string, string>();
	for (const [name, file] of members) texts.set(name, await file.text());
	return texts;
}

describe("debug report bundle over the session storage", () => {
	it.each(backends)("bundles the transcript tree the %s storage holds", async (_name, open) => {
		const root = await reportRoot();
		const storage = await open();
		setDefaultSessionStorage(storage);
		const projectDir = path.join(root, "sessions", "project");
		const sessionFile = path.join(projectDir, "2026-11-02T00-00-00_CURRENT.jsonl");
		const artifactsDir = sessionFile.slice(0, -6);
		await storage.writeText(sessionFile, '{"type":"session","id":"CURRENT"}\n');
		await storage.writeText(path.join(artifactsDir, "SubTask.jsonl"), '{"type":"session","id":"SubTask"}\n');
		await storage.writeText(
			path.join(artifactsDir, "SubTask", "SubTask.Nested.jsonl"),
			'{"type":"session","id":"Nested"}\n',
		);
		await Bun.write(path.join(artifactsDir, "1.bash.log"), "tool output");
		const otherSecret = `other-session-${crypto.randomUUID()}`;
		await storage.writeText(
			path.join(projectDir, "2026-11-01T00-00-00_OTHER.jsonl"),
			`{"secret":"${otherSecret}"}\n`,
		);

		const result = await createReportBundle({ sessionFile });
		const texts = await archiveTexts(result.path);
		await fs.rm(result.path, { force: true });

		expect(texts.get("session.jsonl")).toBe('{"type":"session","id":"CURRENT"}\n');
		expect(texts.get("artifacts/SubTask.jsonl")).toBe('{"type":"session","id":"SubTask"}\n');
		expect(texts.get("artifacts/SubTask/SubTask.Nested.jsonl")).toBe('{"type":"session","id":"Nested"}\n');
		expect(texts.get("artifacts/1.bash.log")).toBe("tool output");
		expect([...texts.values()].some(text => text.includes(otherSecret))).toBe(false);
	});
});
