/** Regression: the all-projects picker scans the given custom sessions root, including its loose transcripts. */
import { beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { allProjectsRootFor, listAllSessionsForPicker } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir, getSessionsDir } from "@oh-my-pi/pi-utils";
import { useTempAgentDir, writeJsonl } from "./helpers/session-dirs-3";

/** The store's transcript filenames pair a timestamp slug with the session id. */
const NAME = (id: string): string => `2026-10-15T00-00-0${id.slice(-1)}-000Z_${id}.jsonl`;

const session = (id: string, cwd: string, prompt: string): object[] => [
	{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp: "2026-10-15", cwd },
	{
		type: "message",
		id: `u-${id}`,
		parentId: null,
		timestamp: "2026-10-15",
		message: { role: "user", content: prompt, timestamp: 0 },
	},
	{
		type: "message",
		id: `a-${id}`,
		parentId: `u-${id}`,
		timestamp: "2026-10-15",
		message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: 0 },
	},
];

describe("all-projects listing", () => {
	const dirs = useTempAgentDir("omp-session-all-projects-");
	let storage: FileSessionStorage;

	beforeEach(() => {
		storage = new FileSessionStorage();
	});

	it("lists every project under a custom sessions root, buckets and loose transcripts alike", async () => {
		const root = TempDir.createSync("omp-session-all-projects-root-");
		try {
			const bucketA = root.join("--alpha----proj-a--");
			const bucketB = root.join("--beta----proj-b--");
			const idA = "0198aaaa-0000-7000-8000-000000000001";
			const idB = "0198aaaa-0000-7000-8000-000000000002";
			const idLoose = "0198aaaa-0000-7000-8000-000000000003";
			await writeJsonl(path.join(bucketA, NAME(idA)), session(idA, "/proj/a", "alpha prompt"));
			await writeJsonl(path.join(bucketB, NAME(idB)), session(idB, "/proj/b", "beta prompt"));
			const loosePath = await writeJsonl(root.join(NAME(idLoose)), session(idLoose, "/proj/c", "loose prompt"));

			const listing = await listAllSessionsForPicker(storage, new Set(), root.path());
			const sessions = await listing.complete;
			expect(sessions.map(s => s.id).sort()).toEqual([idA, idB, idLoose].sort());
			expect(sessions.find(s => s.path === loosePath)?.cwd).toBe("/proj/c");
		} finally {
			root.removeSync();
		}
	});

	it("does not descend into a per-session artifact dir beside its transcript, keeping subagent transcripts out of the listing", async () => {
		const root = TempDir.createSync("omp-session-artifact-root-");
		try {
			const idMain = "0198aaaa-0000-7000-8000-000000000004";
			const idSub = "0198aaaa-0000-7000-8000-000000000005";
			await writeJsonl(root.join(NAME(idMain)), session(idMain, "/proj/a", "main prompt"));
			// A transcript `<ts>_<id>.jsonl` keeps its subagent transcripts in the artifact dir
			// `<ts>_<id>/` beside it (`<AgentId>.jsonl`, `__advisor.jsonl`), like task/executor.ts writes them.
			const artifactsDir = root.join(NAME(idMain).slice(0, -".jsonl".length));
			await writeJsonl(path.join(artifactsDir, NAME(idSub)), session(idSub, "/proj/a", "subagent prompt"));

			const listing = await listAllSessionsForPicker(storage, new Set(), root.path());
			const sessions = await listing.complete;
			expect(sessions.map(s => s.id)).toEqual([idMain]);
		} finally {
			root.removeSync();
		}
	});

	it("keeps the default store's bucket-only shape, yet includes a loose file once the dir is passed explicitly", async () => {
		const sessionsDir = getSessionsDir();
		const bucket = path.join(sessionsDir, "--alpha----proj-a--");
		const idBucket = "0198aaaa-0000-7000-8000-000000000001";
		const idLoose = "0198aaaa-0000-7000-8000-000000000002";
		await writeJsonl(path.join(bucket, NAME(idBucket)), session(idBucket, "/proj/a", "alpha prompt"));
		await writeJsonl(path.join(sessionsDir, NAME(idLoose)), session(idLoose, "/proj/c", "loose prompt"));

		// Default root: only the bucket is part of the layout, so the loose file stays out.
		const defaultListing = await listAllSessionsForPicker(storage, new Set());
		expect(await defaultListing.complete).toHaveLength(1);
		// The same directory passed explicitly acts as its own root, where a loose transcript belongs.
		const explicitListing = await listAllSessionsForPicker(storage, new Set(), sessionsDir);
		expect(await explicitListing.complete).toHaveLength(2);
	});

	it("scopes all-projects to the whole default store for a terminal in a default bucket, and to a custom dir itself", () => {
		const custom = path.join(dirs.dir, "custom-sessions");
		expect(allProjectsRootFor(path.join(getSessionsDir(), "proj-a"))).toBeUndefined();
		expect(allProjectsRootFor(custom)).toBe(custom);
		expect(allProjectsRootFor(getSessionsDir())).toBeUndefined();
		// In-memory sessions (`--no-session`) carry no session dir: the listing falls back to the default store.
		expect(allProjectsRootFor("")).toBeUndefined();
		expect(SessionManager.inMemory(dirs.cwd).getLaunchSessionDir()).toBe("");
	});

	it("lists the default store after a session file from another folder is opened, unless the launch named a dir", async () => {
		const id = "0198aaaa-0000-7000-8000-000000000008";
		const file = await writeJsonl(path.join(dirs.dir, "elsewhere", NAME(id)), session(id, dirs.cwd, "opened prompt"));
		const opened = await SessionManager.open(file);
		expect(allProjectsRootFor(opened.getLaunchSessionDir())).toBeUndefined();
		await opened.close();

		const custom = path.join(dirs.dir, "custom-sessions");
		const picked = await SessionManager.open(file, undefined, undefined, { launchSessionDir: custom });
		expect(allProjectsRootFor(picked.getLaunchSessionDir())).toBe(custom);
		await picked.close();
	});

	it("keeps the launch root as the in-session all-projects scope after a cross-project resume", async () => {
		const launchRoot = path.join(dirs.dir, "custom-sessions");
		const idResumed = "0198aaaa-0000-7000-8000-000000000007";
		// The recorded cwd exists, so the resume hops into the session's own bucket, as a cross-project resume does.
		const recordedCwd = path.join(dirs.dir, "proj-b");
		await Bun.write(path.join(recordedCwd, ".keep"), "");
		const resumedFile = await writeJsonl(
			path.join(dirs.dir, "--beta----proj-b--", NAME(idResumed)),
			session(idResumed, recordedCwd, "resumed prompt"),
		);
		// Launch with a custom `--session-dir`, then resume a cross-project session the way the
		// in-session picker does: a `setSessionFile` switch on the live manager.
		const manager = SessionManager.create(dirs.cwd, launchRoot);
		await manager.setSessionFile(resumedFile);
		expect(manager.getSessionDir()).toBe(path.dirname(resumedFile));
		expect(manager.getCwd()).toBe(recordedCwd);
		// The in-session all-projects picker keeps the launch-configured root, not the resumed session's bucket.
		expect(manager.getLaunchSessionDir()).toBe(launchRoot);
		expect(allProjectsRootFor(manager.getSessionDir())).toBe(path.dirname(resumedFile));
		expect(allProjectsRootFor(manager.getLaunchSessionDir())).toBe(launchRoot);
	});
});
