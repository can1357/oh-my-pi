import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getFileChangePrivacy } from "@oh-my-pi/pi-coding-agent/exec/file-change-privacy";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type FileChangePrivacy, TouchSession } from "@oh-my-pi/pi-natives";
import { __saveDirsForTests, setAgentDir, setProfile } from "@oh-my-pi/pi-utils/dirs";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { withEnv } from "./helpers/Ucodingagen4";

async function reportedAfterEdit(file: string, privacy: FileChangePrivacy): Promise<string[]> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	await fs.writeFile(file, "before");
	const session = await TouchSession.snapshot(file, privacy);
	await fs.writeFile(file, "after");
	return (await session.close()).map(change => change.after?.toString() ?? "");
}

it("reports project .omp edits inside relocated worktrees without journaling sibling credentials or either session's artifacts", async () => {
	await using temp = await TempDir.create("@omp-touch-privacy-");
	const work = temp.join("custom-agent", "checkouts");
	const repo = path.join(work, "repo");
	const transcript = path.join(repo, "journal.txt");
	const own = path.join(repo, "own");
	const parent = path.join(repo, "parent");
	const kube = path.join(repo, "cluster");
	const daemon = path.join(repo, "service");
	const journals = path.join(repo, "journals");
	const restore = __saveDirsForTests();
	try {
		setAgentDir(temp.join("custom-agent"));
		await withEnv(
			{
				OMP_WORKTREE_DIR: work,
				OMP_DAEMON_DIR: daemon,
				PI_CODING_AGENT_SESSION_DIR: journals,
				KUBECONFIG: [temp.join("another-cluster"), kube].join(path.delimiter),
			},
			async () => {
				const privacy = getFileChangePrivacy({
					session: {
						cwd: repo,
						hasUI: false,
						settings: Settings.isolated(),
						getSessionFile: () => transcript,
						getSessionSpawns: () => null,
						getArtifactsDir: () => own,
						localProtocolOptions: { getArtifactsDir: () => parent },
					},
				});
				for (const file of [
					transcript,
					kube,
					path.join(own, "private.txt"),
					path.join(parent, "private.txt"),
					path.join(daemon, "private.txt"),
					path.join(journals, "other.txt"),
					temp.join("custom-agent", "internal.txt"),
				]) {
					expect(await reportedAfterEdit(file, privacy)).toEqual([]);
				}
				expect(await reportedAfterEdit(path.join(repo, ".omp", "rules.txt"), privacy)).toEqual(["after"]);
			},
		);
	} finally {
		restore();
	}
});

it("opening a loose transcript leaves adjacent source visible; an explicitly designated session directory hides sibling transcripts", async () => {
	await using temp = await TempDir.create("@omp-touch-session-dir-");
	const cwd = temp.join("project");
	const storageDir = path.join(cwd, "records");
	await fs.mkdir(cwd);
	const restore = __saveDirsForTests();
	try {
		setAgentDir(temp.join("agent"));
		const manager = await SessionManager.open(path.join(cwd, "loose.jsonl"), undefined, undefined, {
			initialCwd: cwd,
			suppressBreadcrumb: true,
		});
		try {
			const session = {
				cwd,
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => manager.getSessionFile() ?? null,
				getArtifactsDir: () => manager.getArtifactsDir(),
				getSessionSpawns: () => null,
				sessionManager: manager,
			};
			expect(await reportedAfterEdit(path.join(cwd, "other.jsonl"), getFileChangePrivacy({ session }))).toEqual([
				"after",
			]);
			await manager.newSession({ sessionDir: storageDir });
			expect(
				await reportedAfterEdit(path.join(storageDir, "other.jsonl"), getFileChangePrivacy({ session })),
			).toEqual([]);
		} finally {
			await manager.close();
		}
	} finally {
		restore();
	}
});

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"a named profile hides shared split XDG state but not default or active-profile managed checkouts",
	async () => {
		await using temp = await TempDir.create("@omp-touch-xdg-");
		for (const category of ["data", "state", "cache"])
			await fs.mkdir(temp.join(category, "omp", "profiles", "touch-test"), { recursive: true });
		const restore = __saveDirsForTests();
		try {
			await withEnv(
				{
					XDG_DATA_HOME: temp.join("data"),
					XDG_STATE_HOME: temp.join("state"),
					XDG_CACHE_HOME: temp.join("cache"),
				},
				async () => {
					setProfile("touch-test");
					const privacy = getFileChangePrivacy();
					for (const category of ["data", "state", "cache"]) {
						expect(await reportedAfterEdit(temp.join(category, "omp", "private.txt"), privacy)).toEqual([]);
					}
					for (const checkout of [
						temp.join("data", "omp", "wt", "checkout"),
						temp.join("data", "omp", "profiles", "touch-test", "remote", "mount"),
					]) {
						expect(await reportedAfterEdit(path.join(checkout, "source.txt"), privacy)).toEqual(["after"]);
					}
				},
			);
		} finally {
			restore();
		}
	},
);
