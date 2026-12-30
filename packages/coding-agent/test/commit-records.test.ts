import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { sessionCommits } from "@oh-my-pi/pi-coding-agent/commit/selective/changed-worktrees";
import { CommitWatch } from "@oh-my-pi/pi-coding-agent/commit/selective/commit-records";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { JsRuntime } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import type { HostEvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime, extensionToolSourceInfo } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { RegisteredToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { customToolToDefinition } from "@oh-my-pi/pi-coding-agent/sdk";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { createEvalCustomTools, describeEvalTools } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import * as isolationRunner from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { mergeTaskBranches } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { runInProcessTab } from "@oh-my-pi/pi-coding-agent/tools/browser/in-process-run";
import type {
	ComputerSessionSnapshot,
	ComputerWorkerInbound,
	ComputerWorkerOutbound,
} from "@oh-my-pi/pi-coding-agent/tools/computer/protocol";
import { ComputerSupervisor } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { THREAD_SERVICES } from "@oh-my-pi/pi-coding-agent/thread/services/index";
import { toWorkerCustomTool } from "@oh-my-pi/pi-coding-agent/thread/services/integrations";
import type { CommitRecordsProbe } from "./fixtures/commit-records-worker";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { PYTHON_INTEGRATION } from "./helpers/codingagen-11";
import { type ServiceWorker, startServiceWorker } from "./helpers/service-worker";
import { cleanupTempDirs, git, initRepo, tempDir } from "./helpers/tcodingagen38";

const HOUR = 3_600_000;
let root: string;
let journal: ChangeJournal;
let watch: CommitWatch;

// An eval cell reports its writes through the daemon: use one of its own, not the user's or the CI host's.
let daemon: IsolatedDaemon | undefined;
beforeAll(async () => {
	daemon = await IsolatedDaemon.create();
});
afterAll(async () => {
	await disposeAllVmContexts();
	await daemon?.dispose();
}, 30_000);

beforeEach(async () => {
	root = await fs.realpath(await tempDir());
	journal = ChangeJournal.at(path.join(root, "artifacts"));
	watch = CommitWatch.at(journal);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTempDirs();
});

/** A repository whose only commit is older than the session. */
async function repository(name = "repo"): Promise<string> {
	const dir = path.join(root, name);
	await fs.mkdir(dir, { recursive: true });
	await initRepo(dir);
	await commit(dir, "seed", "a.ts", HOUR);
	return dir;
}

/** Commit `file` as if `age` ms ago, which also tells commits of one second apart. */
async function commit(repo: string, message: string, file: string, age = 0, ...options: string[]): Promise<void> {
	await Bun.write(path.join(repo, file), `${message}\n`);
	await git(repo, ["add", file]);
	const date = new Date(Date.now() - age).toISOString();
	await git(repo, ["commit", "-qm", message, ...options], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
}

async function commitAs(repo: string, author: string, message: string, file: string, age = 0): Promise<void> {
	await commit(repo, message, file, age, "--author", author);
}

/** Put `date` in the author line of the latest commit as it is, whether or not Git would write it so. */
async function dateAuthor(repo: string, date: string): Promise<void> {
	const raw = await git(repo, ["cat-file", "commit", "HEAD"]);
	const object = path.join(root, "object");
	await Bun.write(object, raw.replace(/^(author .*>).*$/m, `$1${date}`));
	const sha = await git(repo, ["hash-object", "-t", "commit", "-w", "--literally", object]);
	await git(repo, ["reset", "-q", "--soft", sha.trim()]);
}

async function commitDated(repo: string, message: string, file: string, date: string): Promise<void> {
	await commitAs(repo, "Else <else@example.com>", message, file);
	await dateAuthor(repo, date);
}

/** Start a run as if `ago` ms back. */
function start(repo: string, ago: number): () => void {
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() - ago);
	const end = watch.run(repo);
	clock.mockRestore();
	return end;
}

/** Do `work` as a run that started `ago` ms back. */
async function run(repo: string, work: () => Promise<unknown>, ago = 0): Promise<void> {
	const end = start(repo, ago);
	await work();
	end();
}

/** Journal a write of `file`, `ago` ms back when an older omp recorded it. */
async function wrote(file: string, ago?: number): Promise<void> {
	await journal.flush();
	if (ago !== undefined) {
		const record = { type: "change", at: Date.now() - ago, agent: "Main", tool: "write", path: file };
		await fs.mkdir(journal.dir, { recursive: true });
		await fs.appendFile(path.join(journal.dir, "changes.jsonl"), `${JSON.stringify(record)}\n`);
		return;
	}
	await Bun.write(file, "mine\n");
	journal.recordChange({ agent: "Main", tool: "write", path: file, before: null, after: "mine\n" });
	watch.wrote(file);
}

async function subjects(repo: string): Promise<string[]> {
	const { changes, commits } = await journal.readAll();
	return (await sessionCommits(changes, repo, commits)).map(({ subject }) => subject);
}

/** Subjects of the recorded commits, first recorded first, also of those `repo` no longer lists. */
async function recorded(repo: string): Promise<string[]> {
	const { commits } = await journal.readAll();
	const made = commits.filter(({ sha }) => sha);
	return Promise.all(made.map(async ({ sha }) => (await git(repo, ["log", "-1", "--format=%s", sha!])).trim()));
}

function session(cwd: string, extra: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({ "bashInterceptor.enabled": false }),
		trackCommits: (dir, nested) => watch.run(dir, nested),
		...extra,
	};
}

const COMMIT = "git -c user.name=T -c user.email=t@example.com commit -q --allow-empty -m";

/** Run `code` as `tab.run()` does in a tab whose code executes in this process. */
async function runInFakeTab(owner: ToolSession, code: string): Promise<void> {
	const runtime = new JsRuntime({ initialCwd: owner.cwd, sessionId: `tab-${crypto.randomUUID()}` });
	try {
		const tab = {
			runLabel: "fake-run",
			page: {},
			browser: {},
			ensureRuntime: () => runtime,
			setRunContext() {},
			clearRunContext() {},
			discardRuntime() {},
		};
		await runInProcessTab(tab, { code, timeoutMs: 60_000, session: owner, snapshot: { cwd: owner.cwd } });
	} finally {
		runtime.dispose();
	}
}

/** Run bash `commands` one after the other as the code of a `computer.run()` does, from a worker without a desktop. */
async function runOnFakeDesktop(owner: ToolSession, commands: string[]): Promise<void> {
	const left = [...commands];
	let run = "";
	let emit: (message: ComputerWorkerOutbound) => void = () => {};
	const next = () => {
		const command = left.shift();
		if (command === undefined)
			emit({
				type: "result",
				id: run,
				ok: true,
				payload: { displays: [], returnValue: undefined, screenshots: [] },
			});
		else
			emit({
				type: "tool-call",
				id: `call-${left.length}`,
				runId: run,
				name: "bash",
				args: { command, timeout: 60 },
			});
	};
	const worker = {
		send(message: ComputerWorkerInbound) {
			if (message.type === "run") run = message.id;
			if (message.type === "run" || message.type === "tool-reply") queueMicrotask(next);
			else if (message.type === "close") queueMicrotask(() => emit({ type: "closed" }));
		},
		onMessage(handler: typeof emit) {
			emit = handler;
			queueMicrotask(() => handler({ type: "ready" }));
			return () => {};
		},
		onError: () => () => {},
		terminate: async () => {},
	};
	const escapeStops = { read: () => 0, forget() {} };
	const supervisor = new ComputerSupervisor(owner, () => worker, undefined, callSessionTool, escapeStops);
	try {
		await supervisor.run("", 60_000, { cwd: owner.cwd, sessionId: "desktop" } as ComputerSessionSnapshot);
	} finally {
		await supervisor.close();
	}
}

describe("recorded commits", () => {
	it("lists the user's own commits of session files, and nobody else's", async () => {
		const repo = await repository();
		await wrote(path.join(repo, "a.ts"));
		await commitAs(repo, "Else <else@example.com>", "other person", "a.ts");
		await commitAs(repo, "Test <else@example.com>", "other email", "a.ts");
		await commitAs(repo, "Else <test@example.com>", "other name", "a.ts");
		await commit(repo, "user's", "a.ts");
		await commit(repo, "user's, no session file", "x.ts");
		await run(repo, () => commit(repo, "agent's", "a.ts"));
		expect(await subjects(repo)).toEqual(["agent's", "user's"]);
		expect(await recorded(repo)).toEqual(["agent's"]);
	});

	it("takes the user's identity from the repository's own config, as Git stores it", async () => {
		const [repo, other] = [await repository(), await repository("other")];
		await git(other, ["config", "user.name", "Doe <Jr>."]);
		await git(other, ["config", "user.email", "<doe@example.com>"]);
		for (const dir of [repo, other]) {
			await wrote(path.join(dir, "a.ts"));
			await commitAs(dir, "Test <test@example.com>", "by Test", "a.ts");
			await commitAs(dir, "Doe Jr. <doe@example.com>", "by Doe", "a.ts");
		}
		expect([await subjects(repo), await subjects(other)]).toEqual([["by Test"], ["by Doe"]]);
	});

	it("keeps judging by files alone where Git's configuration names no user", async () => {
		const repo = await repository();
		await git(repo, ["config", "user.name", ""]);
		await git(repo, ["config", "user.email", ""]);
		await wrote(path.join(repo, "a.ts"));
		// As with a config file that only the user's shell names.
		const identity = ["-c", "user.name=Cfg User", "-c", "user.email=cfg@example.com"];
		await git(repo, [...identity, "commit", "-qam", "user's"]);
		await git(repo, [...identity, "commit", "-q", "--allow-empty", "-m", "user's, no session file"]);
		expect(await subjects(repo)).toEqual(["user's"]);
	});

	it.each([" 1500000000 +051800", " 1500000000 +9900", ""])(
		"leaves out someone else's old commit with the unreadable author date '%s', and records a copy of it",
		async date => {
			const repo = await repository();
			await git(repo, ["checkout", "-q", "-b", "side"]);
			await commitDated(repo, "picked", "p.ts", date);
			await git(repo, ["checkout", "-q", "main"]);
			await commitDated(repo, "old", "a.ts", date);
			await wrote(path.join(repo, "a.ts"));
			await commit(repo, "user's", "a.ts");
			expect(await subjects(repo)).toEqual(["user's"]);
			await run(repo, async () => {
				await git(repo, ["cherry-pick", "side"]);
				await commit(repo, "agent's", "x.ts");
			});
			expect(await subjects(repo)).toEqual(["agent's", "picked", "user's"]);
		},
	);

	it("lists what the user committed while omp was closed, and goes on recording once resumed", async () => {
		const repo = await repository();
		await wrote(path.join(repo, "a.ts"));
		await run(repo, () => commit(repo, "before closing", "1.ts"));
		await journal.flush();
		await commit(repo, "while closed", "a.ts");
		await commitAs(repo, "Else <else@example.com>", "theirs while closed", "a.ts");
		// Another process has its own journal object on the same file, and starts elsewhere.
		journal = new ChangeJournal(journal.dir);
		watch = CommitWatch.at(journal);
		expect(await journal.commitRoots()).toEqual(new Set([repo]));
		await Bun.sleep(0);
		await run(root, () => commit(repo, "resumed", "2.ts"));
		expect(await subjects(repo)).toEqual(["resumed", "while closed", "before closing"]);
		expect(await recorded(repo)).toEqual(["before closing", "resumed"]);
	});

	it.each(["removed", "no worktree any more"])(
		"does not record in the repository around a recorded worktree that is %s once omp is resumed",
		async how => {
			const repo = await repository();
			const [gone, kept] = [path.join(repo, ".worktrees/gone"), path.join(repo, ".worktrees/kept")];
			for (const dir of [gone, kept]) {
				await git(repo, ["worktree", "add", "-q", "--detach", dir]);
				await wrote(path.join(dir, "a.ts"));
				await run(dir, () => commit(dir, `in ${path.basename(dir)}`, "a.ts"));
			}
			await journal.flush();
			if (how === "removed") await git(repo, ["worktree", "remove", gone]);
			else await fs.rm(path.join(gone, ".git"));
			await git(repo, ["merge", "-q", "--ff-only", (await git(kept, ["rev-parse", "HEAD"])).trim()]);

			journal = new ChangeJournal(journal.dir);
			const restored = vi.spyOn(journal, "commitRoots");
			watch = CommitWatch.at(journal);
			expect(await restored.mock.results[0]!.value).toEqual(new Set([gone, kept]));
			await run(kept, () => commitAs(repo, "Else <else@example.com>", "theirs", "t.ts"));
			await git(kept, ["merge", "-q", "--ff-only", "main"]);
			expect(await subjects(kept)).toEqual(["in kept"]);
			// The worktree that is still there is recorded again.
			await run(root, () => commit(kept, "resumed", "r.ts"));
			expect(await subjects(kept)).toEqual(["resumed", "in kept"]);
		},
	);

	it("lists a commit whose files the journal missed", async () => {
		const repo = await repository();
		await run(repo, () => commit(repo, "generated", "generated.ts"));
		expect(await subjects(repo)).toEqual(["generated"]);
	});

	it("records nothing for pull, checkout, reset, fast-forward and merge, also when amended", async () => {
		const upstream = await repository("upstream");
		const repo = path.join(root, "repo");
		await git(root, ["clone", "-q", upstream, repo]);
		await git(repo, ["config", "user.name", "Test"]);
		await git(repo, ["config", "user.email", "test@example.com"]);
		await commit(upstream, "pulled", "p.ts");
		await git(repo, ["checkout", "-q", "-b", "side"]);
		await commit(repo, "side", "s.ts");
		await git(repo, ["checkout", "-q", "main"]);
		await run(repo, async () => {
			await git(repo, ["pull", "-q", "--ff-only"]);
			await git(repo, ["merge", "-q", "--no-edit", "side"]);
			await git(repo, ["commit", "-q", "--amend", "-m", "amended merge"]);
			await git(repo, ["checkout", "-q", "side"]);
			await git(repo, ["checkout", "-q", "main"]);
			await git(repo, ["reset", "-q", "--hard", "HEAD~1"]);
			await git(repo, ["merge", "-q", "side"]).catch(() => {});
		});
		expect(await recorded(repo)).toEqual([]);
		expect(await subjects(repo)).toEqual([]);
	});

	it("lists what amending and rebasing made of a commit, and not the commits rebased with it", async () => {
		const repo = await repository();
		await git(repo, ["checkout", "-q", "-b", "topic"]);
		await commit(repo, "theirs", "t.ts", HOUR / 2);
		await run(repo, () => commit(repo, "draft", "m.ts"));
		await run(repo, () => git(repo, ["commit", "-q", "--amend", "-m", "amended"]));
		expect(await subjects(repo)).toEqual(["amended"]);
		await git(repo, ["checkout", "-q", "main"]);
		await commit(repo, "upstream", "u.ts", HOUR / 4);
		await git(repo, ["checkout", "-q", "topic"]);
		const old = (await git(repo, ["rev-parse", "HEAD"])).trim();
		await run(repo, () => git(repo, ["rebase", "-q", "main"]));

		const { changes, commits } = await journal.readAll();
		const listed = await sessionCommits(changes, repo, commits);
		expect(listed.map(({ subject }) => subject)).toEqual(["amended"]);
		expect(listed[0]!.sha).toBe((await git(repo, ["rev-parse", "HEAD"])).trim());
		expect(listed[0]!.sha).not.toBe(old);
	});

	it("lists an amended commit whose author name Git's log shows in another encoding", async () => {
		const repo = await repository();
		const config = "[user]\n\tname = J\xf6rg\n[i18n]\n\tcommitEncoding = ISO-8859-1\n\tlogOutputEncoding = UTF-8\n";
		await fs.appendFile(path.join(repo, ".git/config"), Buffer.from(config, "latin1"));
		await run(repo, () => commit(repo, "draft", "m.ts"));
		await git(repo, ["commit", "-q", "--amend", "-m", "amended"]);
		expect(await subjects(repo)).toEqual(["amended"]);
	});

	it("lists a squash of recorded commits, on a detached HEAD", async () => {
		const repo = await repository();
		await git(repo, ["checkout", "-q", "--detach"]);
		await run(repo, async () => {
			await commit(repo, "one", "1.ts");
			await commit(repo, "two", "2.ts");
		});
		await run(repo, () =>
			git(repo, ["rebase", "-q", "-i", "HEAD~2"], {
				GIT_SEQUENCE_EDITOR: "sed -i.bak -e '2s/pick/squash/'",
				GIT_EDITOR: "true",
			}),
		);
		expect(await subjects(repo)).toEqual(["one"]);
		expect((await git(repo, ["rev-list", "--count", "HEAD"])).trim()).toBe("2");
	});

	/** Merge the branch `task` as the work of a subagent, whose first own commit follows `baseSha`. */
	async function mergeSubagent(repo: string, baseSha: string): Promise<void> {
		const end = watch.run(repo);
		await mergeTaskBranches(repo, [{ branchName: "task", taskId: "Sub", description: "work", baseSha }]);
		end();
	}

	it("records the commits of a merged subagent, and finds them by id only", async () => {
		const repo = await repository();
		const baseSha = (await git(repo, ["rev-parse", "HEAD"])).trim();
		await git(repo, ["checkout", "-q", "-b", "task"]);
		await commit(repo, "subagent's", "s.ts", HOUR / 2);
		await git(repo, ["checkout", "-q", "main"]);
		await commit(repo, "meanwhile", "m.ts", HOUR / 3);
		await mergeSubagent(repo, baseSha);
		expect(await recorded(repo)).toEqual(["subagent's"]);
		expect(await subjects(repo)).toEqual(["subagent's"]);
		await git(repo, ["checkout", "-q", "task"]);
		expect(await subjects(repo)).toEqual([]);
	});

	it("does not list a commit a merged subagent pulled once git pull --rebase drops its copy", async () => {
		const upstream = await repository("upstream");
		const repo = path.join(root, "repo");
		await git(root, ["clone", "-q", "-c", "user.name=Test", "-c", "user.email=test@example.com", upstream, repo]);
		const baseSha = (await git(repo, ["rev-parse", "HEAD"])).trim();
		await wrote(path.join(repo, "s.ts"), HOUR);
		await commit(repo, "apart", "x.ts", HOUR / 3);
		await commitAs(upstream, "Else <else@example.com>", "theirs", "t.ts", HOUR / 2);
		await git(repo, ["fetch", "-q"]);
		await git(repo, ["checkout", "-q", "-b", "task", "origin/main"]);
		await commit(repo, "subagent's", "s.ts", HOUR / 4);
		await git(repo, ["checkout", "-q", "main"]);
		await mergeSubagent(repo, baseSha);
		expect(await subjects(repo)).toEqual(["subagent's", "theirs"]);
		await git(repo, ["pull", "-q", "--rebase"]);
		// The subagent's own commit changes a session file.
		expect(await subjects(repo)).toEqual(["subagent's"]);
		expect(await git(repo, ["log", "--format=%s", "-3"])).toBe("subagent's\napart\ntheirs\n");
	});

	it("records cherry-picks and reverts", async () => {
		const repo = await repository();
		await git(repo, ["checkout", "-q", "-b", "side"]);
		await commit(repo, "picked", "p.ts");
		await git(repo, ["checkout", "-q", "main"]);
		await commit(repo, "apart", "x.ts");
		await run(repo, async () => {
			await git(repo, ["cherry-pick", "side"]);
			await git(repo, ["revert", "--no-edit", "HEAD"]);
		});
		expect(await recorded(repo)).toEqual(["picked", 'Revert "picked"']);
	});

	it("keeps judging by files where Git keeps no log", async () => {
		const repo = await repository();
		await git(repo, ["config", "core.logAllRefUpdates", "false"]);
		await fs.rm(path.join(repo, ".git/logs"), { recursive: true });
		await wrote(path.join(repo, "a.ts"));
		await run(repo, () => commit(repo, "touches a.ts", "a.ts"));
		expect(await subjects(repo)).toEqual(["touches a.ts"]);
	});

	it("judges commits from before the update by files, and later ones by their records", async () => {
		const repo = await repository();
		await wrote(path.join(repo, "a.ts"), HOUR / 2);
		await commit(repo, "before the update", "a.ts", HOUR / 3);
		expect(await subjects(repo)).toEqual(["before the update"]);
		await run(repo, () => commit(repo, "recorded", "other.ts"));
		await commitAs(repo, "Else <else@example.com>", "theirs", "a.ts");
		expect(await subjects(repo)).toEqual(["recorded", "before the update"]);
	});

	it("skips records of commits that older versions wrote", async () => {
		const repo = await repository();
		await wrote(path.join(repo, "a.ts"), HOUR / 2);
		await fs.appendFile(
			path.join(journal.dir, "changes.jsonl"),
			`${JSON.stringify({ type: "commit", at: 1, agent: "Main", sha: "0".repeat(40), paths: ["a.ts"] })}\n`,
		);
		await commit(repo, "guessed", "a.ts", HOUR / 3);
		expect(await subjects(repo)).toEqual(["guessed"]);
	});

	it("lists a commit made by a script that changes no file of the session", async () => {
		const repo = await repository();
		await wrote(path.join(repo, "a.ts"));
		const script = `echo 1.2 > VERSION\ngit add VERSION\n${COMMIT} "release 1.2"\n`;
		await Bun.write(path.join(repo, "release.sh"), script);
		await new BashTool(session(repo)).execute("call", { command: "sh ./release.sh" });
		expect(await subjects(repo)).toEqual(["release 1.2"]);
	});

	it("lists a copy of an older commit, but not the original once the copy is left behind", async () => {
		const repo = await repository();
		await git(repo, ["checkout", "-q", "-b", "release"]);
		await commit(repo, "release", "r.ts", HOUR / 3);
		await git(repo, ["checkout", "-q", "main"]);
		await commit(repo, "user's old", "o.ts", HOUR / 2);
		await commitAs(repo, "Else <else@example.com>", "theirs", "t.ts", HOUR / 4);
		// Something that runs for long.
		const endLong = start(repo, HOUR);
		await run(repo, async () => {
			await git(repo, ["checkout", "-q", "release"]);
			await git(repo, ["cherry-pick", "-n", "main~1"]);
			await git(repo, ["commit", "-q", "-C", "main~1"]);
			await git(repo, ["cherry-pick", "main"]);
			await git(repo, ["commit", "-q", "--amend", "-m", "theirs, reworded"]);
		});
		endLong();
		expect(await subjects(repo)).toEqual(["theirs, reworded", "user's old"]);
		await git(repo, ["checkout", "-q", "main"]);
		expect(await subjects(repo)).toEqual([]);
	});

	it("takes an amended commit for new work only if amending made the agent its author", async () => {
		const repo = await repository();
		await git(repo, ["checkout", "-q", "-b", "release"]);
		await commit(repo, "release", "r.ts", HOUR / 3);
		await git(repo, ["checkout", "-q", "main"]);
		await commitAs(repo, "Else <else@example.com>", "theirs", "t.ts", HOUR / 2);
		// Their commit is from during the run.
		await run(
			repo,
			async () => {
				await git(repo, ["checkout", "-q", "release"]);
				await git(repo, ["cherry-pick", "main"]);
				await git(repo, ["commit", "-q", "--amend", "-m", "theirs, reworded"]);
			},
			HOUR,
		);
		expect(await subjects(repo)).toEqual(["theirs, reworded"]);
		await git(repo, ["checkout", "-q", "main"]);
		expect(await subjects(repo)).toEqual([]);

		await git(repo, ["checkout", "-q", "release"]);
		await run(repo, () => git(repo, ["commit", "-q", "--amend", "--reset-author", "-m", "taken over"]));
		await git(repo, ["commit", "-q", "--amend", "-m", "taken over, reworded"]);
		expect(await subjects(repo)).toEqual(["taken over, reworded"]);
	});

	it("follows a commit through an amend when a merge and another run began during its hook", async () => {
		const repo = await repository();
		const ends = Array.from({ length: 3 }, () => watch.run(repo));
		// Git took the time before the hook, and adds the log entry after it.
		await commit(repo, "work", "w.ts", 10_000);
		for (const end of ends) end();
		expect(await subjects(repo)).toEqual(["work"]);
		await git(repo, ["commit", "-q", "--amend", "-m", "work, reworded"]);
		expect(await subjects(repo)).toEqual(["work, reworded"]);
	});

	it("follows commits that are amended and rebased after their HEAD log is gone", async () => {
		const repo = await repository();
		const linked = path.join(root, "linked");
		await git(repo, ["worktree", "add", "-q", "-b", "topic", linked]);
		await run(linked, async () => {
			await commit(linked, "one", "1.ts", HOUR / 2);
			await commit(linked, "two", "2.ts", HOUR / 3);
		});
		await commit(repo, "upstream", "u.ts", HOUR / 4);
		await git(repo, ["worktree", "remove", linked]);
		await git(repo, ["worktree", "add", "-q", linked, "topic"]);
		await git(linked, ["rebase", "-q", "main"]);
		expect(await subjects(linked)).toEqual(["two", "one"]);
		await fs.rm(path.join(repo, ".git/logs"), { recursive: true });
		await git(linked, ["commit", "-q", "--amend", "-m", "two, amended"]);
		expect(await subjects(linked)).toEqual(["two, amended", "one"]);
	});

	it("follows a commit through git pull --rebase", async () => {
		const upstream = await repository("upstream");
		const repo = path.join(root, "repo");
		await git(root, ["clone", "-q", "-c", "user.name=Test", "-c", "user.email=test@example.com", upstream, repo]);
		await run(repo, () => commit(repo, "mine", "m.ts"));
		await commit(upstream, "pulled", "p.ts", HOUR / 2);
		await run(repo, () => git(repo, ["pull", "-q", "--rebase"]));
		expect(await subjects(repo)).toEqual(["mine"]);
		expect(await git(repo, ["log", "--format=%s", "-2"])).toBe("mine\npulled\n");
	});

	it("records a commit without a message", async () => {
		const repo = await repository();
		await run(repo, () => git(repo, ["commit", "-q", "--allow-empty", "--allow-empty-message", "-m", ""]));
		expect(await subjects(repo)).toEqual([""]);
	});

	it.skipIf(process.platform === "win32")("watches the repository a written link leads to", async () => {
		const [repo, dotfiles] = [await repository(), await repository("dotfiles")];
		const link = path.join(root, "link.ts");
		await fs.symlink(path.join(dotfiles, "a.ts"), link);
		await wrote(link);
		await run(repo, () => commit(dotfiles, "agent's", "other.ts"));
		expect(await subjects(dotfiles)).toEqual(["agent's"]);
	});

	it("records the commits a merged subagent leaves in nested repositories", async () => {
		const repo = await repository();
		const nested = await repository("repo/lib");
		const patch = "diff --git a/b.ts b/b.ts\nnew file mode 100644\n--- /dev/null\n+++ b/b.ts\n@@ -0,0 +1 @@\n+b\n";
		const patchPath = path.join(root, "root.patch");
		await Bun.write(patchPath, "");
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [{ name: "worker", description: "Worker", systemPrompt: "Work.", source: "bundled" }],
			projectAgentsDir: null,
		});
		vi.spyOn(isolationRunner, "prepareIsolationContext").mockResolvedValue({ repoRoot: repo } as never);
		vi.spyOn(isolationRunner, "runIsolatedSubprocess").mockResolvedValue({
			index: 0,
			id: "Sub",
			agent: "worker",
			agentSource: "bundled",
			task: "Work.",
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
			patchPath,
			nestedPatches: [{ relativePath: "lib", patch }],
		});
		const settings = Settings.isolated({
			"task.isolation.enabled": true,
			"task.isolation.merge": "patch",
			"isolation.backend": "rcopy",
		});
		await runStructuredSubagent({
			session: session(repo, { settings, getSessionSpawns: () => "*" }),
			invocationKind: "task",
			assignment: "Work.",
			agent: "worker",
			isolation: { requested: true },
		});
		expect(await recorded(nested)).toEqual(["changes from isolated task(s)"]);
	});

	it("records in linked worktrees, submodules and a repository made during the run", async () => {
		const repo = await repository();
		const linked = path.join(root, "linked");
		await git(repo, ["worktree", "add", "-q", "--detach", linked]);
		await run(linked, () => commit(linked, "in the linked worktree", "l.ts"));
		expect(await subjects(linked)).toEqual(["in the linked worktree"]);
		expect(await subjects(repo)).toEqual([]);

		const sub = path.join(repo, "sub");
		await git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", linked, "sub"]);
		await git(sub, ["config", "user.name", "Test"]);
		await git(sub, ["config", "user.email", "test@example.com"]);
		await run(sub, () => commit(sub, "in the submodule", "s.ts"));
		// The submodule is a clone of the linked worktree.
		expect(await subjects(sub)).toEqual(["in the submodule", "in the linked worktree"]);

		const made = path.join(root, "made");
		await fs.mkdir(made);
		await run(made, async () => {
			await initRepo(made);
			await commit(made, "initial", "i.ts");
		});
		expect(await subjects(made)).toEqual(["initial"]);
	});

	it("lists the agent's commits of a linked worktree in main too, once main is fast-forwarded to them", async () => {
		const repo = await repository();
		const linked = path.join(root, "linked");
		await git(repo, ["worktree", "add", "-q", "-b", "topic", linked]);
		await wrote(path.join(repo, "a.ts"));
		await git(repo, ["checkout", "-q", "a.ts"]);
		await run(linked, async () => {
			await commit(linked, "untracked file", "generated.ts");
			await commitAs(linked, "Agent <agent@example.com>", "session file", "a.ts");
		});
		await commitAs(linked, "Else <else@example.com>", "pushed by someone else", "a.ts");
		expect(await subjects(repo)).toEqual([]);
		await git(repo, ["merge", "-q", "--ff-only", "topic"]);
		expect(await subjects(repo)).toEqual(["session file", "untracked file"]);
		expect(await subjects(linked)).toEqual(["session file", "untracked file"]);
	});

	it("records nothing from a worktree that got the Git directory of a removed one", async () => {
		const repo = await repository();
		const [first, second] = [path.join(root, "feat-a/proj"), path.join(root, "feat-b/proj")];
		const gitDir = async (dir: string) => (await git(dir, ["rev-parse", "--absolute-git-dir"])).trim();
		await git(repo, ["worktree", "add", "-q", "-b", "fa", first]);
		await wrote(path.join(first, "a.ts"));
		const reused = await gitDir(first);
		const replace = async (from: string, to: string, branch: string) => {
			await git(repo, ["worktree", "remove", "--force", from]);
			await git(repo, ["worktree", "add", "-q", "-b", branch, to]);
			expect(await gitDir(to)).toBe(reused);
		};

		// Removed before the run.
		await replace(first, second, "fb");
		await run(repo, () => commitAs(second, "Else <else@example.com>", "theirs", "b.ts"));
		expect(await recorded(repo)).toEqual([]);

		// Removed during the run, after a commit there.
		await replace(second, first, "fc");
		await run(repo, async () => {
			await commit(first, "agent's", "c.ts");
			await replace(first, second, "fd");
			await commitAs(second, "Else <else@example.com>", "theirs too", "d.ts");
		});
		expect(await recorded(repo)).toEqual([]);

		// Removed after the run, before its log was read.
		await replace(second, first, "fe");
		const { promise, resolve } = Promise.withResolvers<[]>();
		journal.recordCommits(() => promise);
		await run(first, () => commit(first, "agent's", "e.ts"));
		await replace(first, second, "ff");
		await commitAs(second, "Else <else@example.com>", "theirs again", "f.ts");
		resolve([]);
		expect(await recorded(repo)).toEqual([]);

		// Removed during the run, and its place has a worktree again, with another Git directory.
		await replace(second, first, "fi");
		await run(repo, async () => {
			await replace(first, second, "fj");
			await git(repo, ["worktree", "add", "-q", "-b", "fk", first]);
			expect(await gitDir(first)).not.toBe(reused);
			await commitAs(second, "Else <else@example.com>", "theirs once more", "h.ts");
		});
		expect(await recorded(repo)).toEqual([]);

		// The new one is recorded as itself, also when it is around the place of the old one.
		const outer = path.join(root, "outer/proj");
		await replace(second, path.join(outer, "proj"), "fg");
		await run(path.join(outer, "proj"), async () => {});
		await replace(path.join(outer, "proj"), outer, "fh");
		await run(outer, () => commit(outer, "agent's", "g.ts"));
		const { commits } = await journal.readAll();
		expect(commits.filter(({ sha }) => sha).map(commit => commit.root)).toEqual([outer]);
	});

	it("does not record in the repository around a worktree that a run removed", async () => {
		const repo = await repository();
		const linked = path.join(repo, ".worktrees/linked");
		const file = path.join(linked, "a.ts");

		// The folder the run started in is gone when it ends.
		await git(repo, ["worktree", "add", "-q", "--detach", linked]);
		await run(linked, async () => {
			await git(repo, ["worktree", "remove", linked]);
			await commitAs(repo, "Else <else@example.com>", "theirs", "b.ts");
		});
		expect(await recorded(repo)).toEqual([]);

		// The shell reports the files it deleted with the worktree.
		await git(repo, ["worktree", "add", "-q", "--detach", linked]);
		await wrote(file);
		await run(root, async () => {
			await fs.rm(linked, { recursive: true });
			watch.wrote(file);
			await commitAs(repo, "Else <else@example.com>", "theirs too", "c.ts");
		});
		expect(await recorded(repo)).toEqual([]);
	});

	it.each(["linked worktree", "clone", "clone whose folder stayed"])(
		"does not record in the repository around a removed %s it never used",
		async kind => {
			const [repo, other] = [await repository(), await repository("other")];
			const nested = path.join(repo, "nested");
			if (kind !== "linked worktree") await git(repo, ["clone", "-q", other, nested]);
			else await git(repo, ["worktree", "add", "-q", "--detach", nested]);
			await run(other, async () => {
				await fs.rm(nested, { recursive: true });
				if (kind === "clone whose folder stayed") await fs.mkdir(nested);
				watch.wrote(path.join(nested, "a.ts"));
			});
			await run(other, () => commitAs(repo, "Else <else@example.com>", "theirs", "b.ts"));
			expect((await journal.readAll()).commits).toEqual([]);

			// A command that starts there uses the repository.
			await run(repo, () => commit(repo, "agent's", "c.ts"));
			expect(await recorded(repo)).toEqual(["agent's"]);
		},
	);

	it.each(["removed", "no repository any more"])(
		"does not record a commit of a cell in the repository around its own, which is %s",
		async how => {
			const repo = await repository();
			const inner = await repository("repo/inner");
			await run(repo, async () => {
				await commit(inner, "in inner", "b.ts");
				const sha = (await git(inner, ["rev-parse", "HEAD"])).trim();
				await fs.rm(how === "removed" ? inner : path.join(inner, ".git"), { recursive: true });
				watch.committed(inner, sha, true);
			});
			expect((await journal.readAll()).commits.filter(({ sha }) => sha)).toEqual([]);
		},
	);

	it.each(["-b topic", "--detach"])(
		"records a commit in a worktree that the run also moved only for its new place (%s)",
		async options => {
			const repo = await repository();
			const [from, to] = [path.join(root, "from"), path.join(root, "to")];
			await git(repo, ["worktree", "add", "-q", ...options.split(" "), from]);
			await wrote(path.join(from, "a.ts"));
			const commitAndMove = async (dir: string, message: string, target: string) => {
				await git(dir, ["commit", "-q", "--allow-empty", "-m", message]);
				await git(repo, ["worktree", "move", dir, target]);
			};
			await run(repo, () => commitAndMove(from, "moved", to));
			expect(await recorded(repo)).toEqual([]);
			await run(to, () => commit(to, "after the move", "b.ts"));
			const { commits } = await journal.readAll();
			expect(commits.filter(({ sha }) => sha).map(commit => commit.root)).toEqual([to]);
			expect(await recorded(repo)).toEqual(["after the move"]);
		},
	);

	it("does not list someone else's commit in main because the agent reworded a copy of it elsewhere", async () => {
		const repo = await repository();
		const linked = path.join(root, "linked");
		await git(repo, ["worktree", "add", "-q", "-b", "release", linked]);
		await commit(linked, "release", "r.ts");
		await git(repo, ["checkout", "-q", "-b", "upstream"]);
		await commitAs(repo, "Else <else@example.com>", "theirs", "t.ts", HOUR / 2);
		await git(repo, ["checkout", "-q", "main"]);
		await run(linked, async () => {});
		// Something that runs for long.
		const endLong = start(repo, HOUR);
		await run(repo, () => git(repo, ["merge", "-q", "--ff-only", "upstream"]));
		await run(linked, async () => {
			await git(linked, ["cherry-pick", "main"]);
			await git(linked, ["commit", "-q", "--amend", "-m", "theirs, for the release"]);
		});
		endLong();
		expect(await subjects(linked)).toEqual(["theirs, for the release"]);
		expect(await subjects(repo)).toEqual([]);
	});

	it("finds a repository made in a folder the session wrote in before", async () => {
		const repo = await repository();
		const inner = path.join(repo, "inner");
		await fs.mkdir(inner);
		await wrote(path.join(inner, "a.ts"));
		await run(repo, () => initRepo(inner));
		await wrote(path.join(inner, "b.ts"));
		await run(root, () => commit(inner, "in the new repository", "c.ts"));
		expect(await subjects(inner)).toEqual(["in the new repository"]);
	});

	it("records a commit of a cell in the repository that the cell made in a folder it wrote in before", async () => {
		const repo = await repository();
		const inner = path.join(repo, "inner");
		await fs.mkdir(inner);
		await run(repo, async () => {
			await wrote(path.join(inner, "a.ts"));
			await initRepo(inner);
			await commit(inner, "in the new repository", "b.ts");
			watch.committed(inner, (await git(inner, ["rev-parse", "HEAD"])).trim(), true);
		});
		const { commits } = await journal.readAll();
		expect(commits.filter(({ sha }) => sha).map(commit => commit.root)).toEqual([inner]);
	});

	it.each(["moved", "copied"])("records only the run's commits in a clone that it %s over a repository", async how => {
		const [repo, clone] = [await repository(), await repository("clone")];
		await wrote(path.join(repo, "a.ts"));
		for (const file of ["1.ts", "2.ts", "3.ts"]) await commit(clone, `before the run, ${file}`, file, HOUR / 2);
		await run(repo, async () => {
			if (how === "moved") {
				await fs.rename(repo, path.join(root, "old"));
				await fs.rename(clone, repo);
			} else {
				await fs.rm(repo, { recursive: true });
				await fs.cp(clone, repo, { recursive: true, preserveTimestamps: true });
			}
			await commit(repo, "agent's", "b.ts");
		});
		expect(await recorded(repo)).toEqual(["agent's"]);
	});

	it("records nothing from a clone put over the repository before its log was read", async () => {
		const [repo, clone] = [await repository(), await repository("clone")];
		for (const file of ["1.ts", "2.ts", "3.ts"]) await commit(clone, `theirs, ${file}`, file);
		const { promise, resolve } = Promise.withResolvers<[]>();
		journal.recordCommits(() => promise);
		await run(repo, () => commit(repo, "agent's", "b.ts"));
		await fs.rename(repo, path.join(root, "old"));
		await fs.rename(clone, repo);
		resolve([]);
		expect(await recorded(repo)).toEqual([]);
	});

	it("records a commit of a run in which Git dropped old entries from the log", async () => {
		const repo = await repository();
		for (const file of ["1.ts", "2.ts"]) await commit(repo, `old, ${file}`, file, HOUR);
		await run(repo, async () => {
			await git(repo, ["reflog", "expire", "--expire=30.minutes.ago", "--expire-unreachable=now", "HEAD"]);
			for (const file of ["3.ts", "4.ts", "5.ts", "6.ts", "7.ts"]) await commit(repo, file, file);
		});
		expect(await recorded(repo)).toEqual(["3.ts", "4.ts", "5.ts", "6.ts", "7.ts"]);
	});

	it("goes on judging commits by files where the file system does not identify the log", async () => {
		const repo = await repository();
		const stat = nodeFs.statSync;
		vi.spyOn(nodeFs, "statSync").mockImplementation(((file: string, options?: nodeFs.StatSyncOptions) =>
			Object.assign(stat(file, options)!, options?.bigint && { birthtimeNs: 0n })) as typeof stat);
		await wrote(path.join(repo, "a.ts"));
		await run(repo, async () => {
			await commit(repo, "session file", "a.ts");
			await commit(repo, "other file", "b.ts");
		});
		expect((await journal.readAll()).commits).toEqual([]);
		expect(await subjects(repo)).toEqual(["session file"]);
	});

	it("leaves out an amended merge with an unreadable author date", async () => {
		const repo = await repository();
		await git(repo, ["checkout", "-q", "-b", "side"]);
		await commit(repo, "side", "s.ts", HOUR / 2);
		await git(repo, ["checkout", "-q", "main"]);
		await commit(repo, "main", "m.ts", HOUR / 2);
		await git(repo, ["merge", "-q", "--no-edit", "side"]);
		await dateAuthor(repo, " 1500000000 +9900");
		await run(repo, () => git(repo, ["commit", "-q", "--amend", "-m", "amended merge"]));
		expect(await subjects(repo)).toEqual([]);
	});

	it.each(["folder", "parent folder", "linked worktree"])(
		"records a commit of commit.draft in a repository opened through a symlinked %s, once resumed",
		async kind => {
			const [repo, other] = [await repository("real/repo"), await repository("other")];
			const linked = path.join(root, "real/linked");
			if (kind === "linked worktree") await git(repo, ["worktree", "add", "-q", "--detach", linked]);
			const target = kind === "linked worktree" ? linked : repo;
			const link = path.join(root, "link");
			await fs.symlink(kind === "parent folder" ? path.dirname(target) : target, link);
			const dir = path.join(link, kind === "parent folder" ? "repo/src" : "src");
			// Written before the resume, so this process has not looked the repository up yet.
			const file = path.join(dir, "new.ts");
			await Bun.write(file, "mine\n");
			journal.recordChange({ agent: "Main", tool: "write", path: file, before: null, after: "mine\n" });

			const tool = session(other, { getArtifactsDir: () => journal.dir });
			const prelude = createCommitPrelude(tool);
			tool.getEvalPreludes = () => [prelude];
			const code = `const d = await commit.draft({ repo: ${JSON.stringify(dir)} });\nawait d.commit("drafted");`;
			await new EvalTool(tool).execute("call", { language: "js", code, timeout: 60 });
			expect(await git(target, ["log", "-1", "--format=%s"])).toBe("drafted\n");
			const { commits } = await journal.readAll();
			expect(commits.filter(({ sha }) => sha).map(commit => commit.root)).toEqual([target]);
			expect(await subjects(target)).toEqual(["drafted"]);
		},
		60_000,
	);

	it("records a bash commit made with git -C in a worktree the session wrote in", async () => {
		const [repo, other] = [await repository(), await repository("other")];
		await wrote(path.join(other, "a.ts"));
		await new BashTool(session(repo)).execute("call", {
			command: `git -C ${other} status -s; ${COMMIT} here; cd ${other} && ${COMMIT} there`,
		});
		expect([await subjects(repo), await subjects(other)]).toEqual([["here"], ["there"]]);
	});

	it.each(["bash", "eval"])(
		"records the commits of a %s call only until it moves to the background",
		async kind => {
			const repo = await repository();
			await wrote(path.join(repo, "a.ts"));
			const [ready, go] = [path.join(root, "ready"), path.join(root, "go")];
			const command = `${COMMIT} foreground; touch '${ready}'; while [ ! -e '${go}' ]; do sleep 0.05; done; ${COMMIT} background`;
			const asyncJobManager = new AsyncJobManager({});
			const steering = new AbortController();
			const context = { toolCall: { steeringSignal: steering.signal } } as unknown as AgentToolContext;
			const owner = session(repo, { asyncJobManager });
			try {
				const call =
					kind === "bash"
						? new BashTool(owner).execute("call", { command, timeout: 60 }, undefined, undefined, context)
						: new EvalTool(owner).execute(
								"call",
								{ language: "js", code: `await sh(${JSON.stringify(command)});`, timeout: 60 },
								undefined,
								undefined,
								context,
							);
				while (!nodeFs.existsSync(ready)) await Bun.sleep(20);
				// A queued message moves the call to the background.
				steering.abort();
				await call;
				await commit(repo, "user's, no session file", "x.ts");
				await commit(repo, "user's", "a.ts");
				await Bun.write(go, "");
				await Promise.all(asyncJobManager.getAllJobs().map(job => job.promise));
				expect(await git(repo, ["log", "-1", "--format=%s"])).toBe("background\n");
				expect(await subjects(repo)).toEqual(["user's", "foreground"]);
			} finally {
				await Bun.write(go, "");
				await asyncJobManager.dispose();
			}
		},
		60_000,
	);

	for (const [how, kind, maxRunningJobs] of [
		["a cell makes", "js", undefined],
		["a cell makes at the job limit", "js", 1],
		["a cell makes through another cell", "py", undefined],
		["a cell makes through a browser run", "tab", undefined],
		["a cell makes through a computer run", "computer", undefined],
	] as const) {
		it.skipIf(kind === "py" && !PYTHON_INTEGRATION)(
			`records the commits of bash calls ${how} only until the cell moves to the background`,
			async () => {
				// Only the calls themselves run in this repository, which the session never wrote in.
				const [repo, cwd] = [await repository(), await repository("other")];
				const file = (name: string) => path.join(root, name);
				const until = (name: string) =>
					`touch '${file(`${name}-ready`)}'; while [ ! -e '${file(name)}' ]; do sleep 0.05; done`;
				const reached = async (name: string) => {
					while (!nodeFs.existsSync(file(`${name}-ready`))) await Bun.sleep(20);
				};
				const commands = [
					`${COMMIT} foreground; ${until("first")}`,
					`${until("second")}; ${COMMIT} background`,
				].map(command => `cd '${cwd}' && ${command}`);
				const js = commands
					.map(command => `await tool.bash(${JSON.stringify({ command, timeout: 60 })});`)
					.join("\n");
				const language = kind === "py" ? "py" : "js";
				const code = {
					js,
					py: `await tool.eval(language="js", code=${JSON.stringify(js)}, timeout=60)`,
					tab: `await __omp_prelude__("host", {});`,
					computer: `await __omp_prelude__("host", {});`,
				}[kind];
				const asyncJobManager = new AsyncJobManager({ maxRunningJobs });
				const steering = new AbortController();
				const context = { toolCall: { steeringSignal: steering.signal } } as unknown as AgentToolContext;
				// Stands for the browser or computer prelude, over a fake page or desktop.
				const host: HostEvalPreludeDefinition = {
					name: "host",
					documentation: "",
					javascript: "",
					python: "",
					exports: [],
					approval: "read",
					invoke: async () => {
						if (kind === "tab") await runInFakeTab(owner, js);
						else await runOnFakeDesktop(owner, commands);
						return { content: [] };
					},
				};
				const owner: ToolSession = session(repo, {
					asyncJobManager,
					getToolContext: () => ({}) as AgentToolContext,
					getToolByName: name =>
						(name === "bash" ? new BashTool(owner) : new EvalTool(owner)) as unknown as AgentTool,
					getEvalPreludes: () => [host],
				});
				try {
					const call = new EvalTool(owner).execute(
						"call",
						{ language, code, timeout: 60 },
						undefined,
						undefined,
						context,
					);
					await reached("first");
					steering.abort();
					await call;
					await commit(cwd, "user's, during a call from before", "x.ts");
					await Bun.write(file("first"), "");
					await reached("second");
					await commit(cwd, "user's, during a later call", "y.ts");
					await Bun.write(file("second"), "");
					await Promise.all(asyncJobManager.getAllJobs().map(job => job.promise));
					expect(await git(cwd, ["log", "-1", "--format=%s"])).toBe("background\n");
					expect(await subjects(cwd)).toEqual(["foreground"]);
				} finally {
					for (const name of ["first", "second"]) await Bun.write(file(name), "");
					await asyncJobManager.dispose();
				}
			},
			60_000,
		);
	}

	it("records the commits of a tool that a cell defined when a subagent calls it, but leaves a call from a cell to that cell", async () => {
		const repo = await repository();
		const owner: ToolSession = session(repo, {
			settings: Settings.isolated({ "bashInterceptor.enabled": false, "eval.tools.enabled": true }),
			getToolContext: () => ({}) as AgentToolContext,
			getToolByName: () => new BashTool(owner) as unknown as AgentTool,
		});
		const code = `tool(async function release() { await tool.bash(${JSON.stringify({ command: `${COMMIT} release` })}); });`;
		await new EvalTool(owner).execute("define", { language: "js", code, timeout: 60 });
		const [release] = createEvalCustomTools(owner, await describeEvalTools(owner, ["release"]));
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			repo,
			SessionManager.inMemory(repo),
			{} as unknown as ModelRegistry,
		);
		const definition = customToolToDefinition(release!);
		const sourceInfo = extensionToolSourceInfo(definition, "<eval>");
		const tool = new RegisteredToolAdapter({ definition, extensionPath: "<eval>", sourceInfo }, runner);
		const call = (context: Partial<AgentToolContext>) =>
			tool.execute("call", {}, undefined, undefined, context as AgentToolContext);
		// A cell of the subagent that makes the call has its own run, which can be in the background.
		await call({ programmatic: true });
		expect(await subjects(repo)).toEqual([]);
		await call({});
		expect(await git(repo, ["log", "-2", "--format=%s"])).toBe("release\nrelease\n");
		expect(await subjects(repo)).toEqual(["release"]);
	}, 60_000);

	it("records what a run committed before it moved to the background only in worktrees used by then", async () => {
		const [repo, later, late] = [await repository(), await repository("later"), await repository("late")];
		const made = path.join(root, "made");
		await fs.mkdir(made);
		const started = Date.now() - 10_000;
		const end = start(repo, 10_000);
		const endNested = watch.run(made, true);
		await commit(later, "user's", "x.ts", 5_000);
		await commit(late, "agent's", "x.ts", 5_000);
		await initRepo(made);
		await commit(made, "nested call's", "x.ts", 5_000);
		// Moves to the background.
		end();
		// The session first writes here only now.
		await wrote(path.join(later, "a.ts"));
		// The run also wrote here before it moved, which is reported once it ends.
		await wrote(path.join(late, "a.ts"));
		watch.wrote(path.join(late, "a.ts"), started);
		endNested();
		end();
		expect(await subjects(later)).toEqual([]);
		expect(await subjects(late)).toEqual(["agent's"]);
		expect(await subjects(made)).toEqual(["nested call's"]);
	});

	it("records nothing while a job that a command left in the background runs", async () => {
		const repo = await repository();
		const go = path.join(root, "go");
		const asyncJobManager = new AsyncJobManager({});
		try {
			const tool = new BashTool(session(repo, { asyncJobManager }));
			const command = `(while [ ! -e '${go}' ]; do sleep 0.05; done; ${COMMIT} job) &`;
			await tool.execute("call", { command, timeout: 30 });
			await commit(repo, "user's", "x.ts");
			await Bun.write(go, "");
			await Promise.all(asyncJobManager.getAllJobs().map(job => job.promise));
			expect(await git(repo, ["log", "-1", "--format=%s"])).toBe("job\n");
			expect(await subjects(repo)).toEqual([]);
		} finally {
			await Bun.write(go, "");
			await asyncJobManager.dispose();
		}
	});

	it.skipIf(process.platform === "win32").each(["left in", "moved to"])(
		"follows a commit through an amend when its hook runs on in a command %s the background",
		async how => {
			const repo = await repository();
			const [hooked, go] = [path.join(root, "hooked"), path.join(root, "go")];
			const hooks = path.join(root, "hooks");
			await Bun.write(
				path.join(hooks, "pre-commit"),
				`#!/bin/sh\ntouch '${hooked}'\nwhile [ ! -e '${go}' ]; do sleep 0.05; done\n`,
			);
			await fs.chmod(path.join(hooks, "pre-commit"), 0o755);
			await git(repo, ["config", "core.hooksPath", hooks]);
			const asyncJobManager = new AsyncJobManager({});
			try {
				const tool = new BashTool(session(repo, { asyncJobManager }));
				const steering = new AbortController();
				const context = { toolCall: { steeringSignal: steering.signal } } as unknown as AgentToolContext;
				// The command is in the background at least a second after Git took the time of the commit.
				const wait = `while [ ! -e '${hooked}' ]; do sleep 0.05; done; sleep 1`;
				const command = how === "left in" ? `${COMMIT} work & ${wait}` : `${COMMIT} work`;
				const call = tool.execute("call", { command, timeout: 30 }, undefined, undefined, context);
				if (how === "moved to") {
					while (!nodeFs.existsSync(hooked)) await Bun.sleep(20);
					await Bun.sleep(1000);
					steering.abort();
				}
				await call;
				expect(await subjects(repo)).toEqual([]);
				await Bun.write(go, "");
				await Promise.all(asyncJobManager.getAllJobs().map(job => job.promise));
				expect(await subjects(repo)).toEqual(["work"]);
				await git(repo, ["commit", "-q", "--allow-empty", "--amend", "-m", "work, reworded"]);
				expect(await subjects(repo)).toEqual(["work, reworded"]);
			} finally {
				await Bun.write(go, "");
				await asyncJobManager.dispose();
			}
		},
	);

	it("records commits of an eval cell and its shell", async () => {
		const repo = await repository();
		const code = `Bun.spawnSync(["sh", "-c", ${JSON.stringify(`${COMMIT} spawned`)}], { cwd: ${JSON.stringify(repo)} });\nawait sh(${JSON.stringify(`${COMMIT} shell`)});`;
		await new EvalTool(session(repo)).execute("call", { language: "js", code, timeout: 60 });
		expect(await subjects(repo)).toEqual(["shell", "spawned"]);
	}, 60_000);
});

describe("commits recorded for subagents on a worker thread", () => {
	const workers: ServiceWorker<CommitRecordsProbe>[] = [];

	async function startWorker(): Promise<CommitRecordsProbe> {
		const url = new URL("./fixtures/commit-records-worker.ts", import.meta.url);
		const worker = await startServiceWorker<CommitRecordsProbe>(url, [...THREAD_SERVICES]);
		workers.push(worker);
		return worker.probe;
	}

	afterEach(async () => {
		await Promise.all(workers.splice(0).map(worker => worker.stop()));
	});

	it("leaves a call of a tool that a cell on the main thread defined to the subagent's cell that makes it", async () => {
		const [repo, elsewhere] = [await repository(), await repository("elsewhere")];
		const subagent = await startWorker();
		const owner: ToolSession = session(repo, {
			settings: Settings.isolated({ "bashInterceptor.enabled": false, "eval.tools.enabled": true }),
			getToolContext: () => ({}) as AgentToolContext,
			getToolByName: () => new BashTool(owner) as unknown as AgentTool,
		});
		const code = `tool(async function release() { await tool.bash(${JSON.stringify({ command: `${COMMIT} release` })}); });`;
		await new EvalTool(owner).execute("define", { language: "js", code, timeout: 60 });
		const [release] = createEvalCustomTools(owner, await describeEvalTools(owner, ["release"]));
		const view = toWorkerCustomTool(release!);
		// The tool commits in its own session's folder, which the subagent never used.
		await subagent.callFromCell(journal.dir, elsewhere, view, false);
		expect(await subjects(repo)).toEqual(["release"]);
		await subagent.callFromCell(journal.dir, elsewhere, view, true);
		expect(await git(repo, ["log", "-2", "--format=%s"])).toBe("release\nrelease\n");
		expect(await subjects(repo)).toEqual(["release"]);
		await subagent.call(view);
		expect(await subjects(repo)).toEqual(["release", "release"]);
	}, 60_000);

	it.each([
		["the main thread", "a worker"],
		["a worker", "the main thread"],
		["a worker", "another worker"],
	])(
		"records a commit made with git -C on %s in a worktree that the session only wrote in on %s",
		async (committer, writer) => {
			const [repo, other] = [await repository(), await repository("other")];
			const [first, second] = [await startWorker(), await startWorker()];
			const commitOn = async (command: string) => {
				if (committer === "a worker") await first.run(journal.dir, repo, command);
				else await new BashTool(session(repo)).execute("call", { command });
			};
			// The committing thread has read the journal before the session writes in the other worktree.
			await commitOn("true");
			const file = path.join(other, "a.ts");
			if (writer === "the main thread") await wrote(file);
			else await second.write(journal.dir, file);
			// Not after `cd`, which the bash tool takes for the folder of the command.
			await commitOn(`${COMMIT.replace("git", `git -C '${other}'`)} generated`);
			expect(await subjects(other)).toEqual(["generated"]);
		},
		60_000,
	);

	it("does not let a run in the background claim commits in a worktree used later once a worker reads the journal", async () => {
		const [repo, later] = [await repository(), await repository("later")];
		const end = start(repo, 10_000);
		await commit(later, "user's", "x.ts", 5_000);
		// Moves to the background.
		end();
		await wrote(path.join(later, "a.ts"));
		await journal.flush();
		const subagent = await startWorker();
		await subagent.run(journal.dir, repo, "true");
		end();
		expect(await subjects(later)).toEqual([]);
	}, 60_000);
});
