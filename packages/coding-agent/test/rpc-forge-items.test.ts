import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";

const row = (number: number, title: string, updatedAt: string, extra: object = {}) => ({
	number,
	title,
	state: "OPEN",
	author: { login: "octocat" },
	updatedAt,
	url: `https://github.com/owner/repo/issues/${number}`,
	...extra,
});

const REPO_VIEW = `"repo view") echo https://github.com/owner/repo ;;`;
const fail = (message: string) => `echo "${message}" >&2; exit 1`;
const GH_SIGNED_OUT = fail("To get started with GitHub CLI, please run:  gh auth login");
/** What `gh` prints instead when `CI` is set. */
const GH_SIGNED_OUT_IN_CI = fail("gh: To use GitHub CLI in automation, set the GH_TOKEN environment variable.");
/** What the real CLIs print when an environment variable names a host that no remote is on. */
const GH_HOST_MISMATCH = fail(
	"none of the git remotes configured for this repository correspond to the GH_HOST environment variable. Try adding a matching remote or unsetting the variable",
);
const GH_HOST_UNSET = fail("set the GH_HOST environment variable to specify which GitHub host to use");
const GITLAB_HOST_MISMATCH = fail(
	"none of the git remotes configured for this repository correspond to the GITLAB_HOST environment variable. Try adding a matching remote or unsetting the variable.",
);
/** What the real CLIs print in a checkout whose remote is on another forge. */
const GH_UNKNOWN_HOST = `echo "none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use \\\`gh auth login\\\`" >&2; exit 1`;
const GLAB_UNKNOWN_HOST = `echo "none of the git remotes configured for this repository point to a known GitLab host. Please use \\\`glab auth login\\\` to authenticate and configure a new host for glab." >&2; exit 1`;

describe.skipIf(process.platform === "win32")("RPC get_forge_items", () => {
	let temp: TempDir;
	let bin: string;
	let client: RpcClient;

	/** Puts a scripted CLI on the agent's PATH; it logs its arguments, then runs `body`. */
	async function fakeCli(name: "gh" | "glab", body: string): Promise<void> {
		const file = path.join(bin, name);
		await Bun.write(file, `#!/bin/sh\necho "$*" >> "${bin}/${name}.log"\n${body}\n`);
		await fs.chmod(file, 0o755);
	}

	const fakeGh = (cases: string) => fakeCli("gh", `case "$1 $2" in\n${cases}\nesac`);
	const json = (value: unknown) => `cat <<'JSON'\n${JSON.stringify(value)}\nJSON\n;;`;
	const calls = (name: "gh" | "glab") => Bun.file(path.join(bin, `${name}.log`)).text();

	function git(...args: string[]): void {
		const result = Bun.spawnSync(["git", ...args], { cwd: temp.path() });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	}

	beforeEach(async () => {
		temp = TempDir.createSync("omp-rpc-forge-");
		const directory = temp.path();
		bin = path.join(directory, "bin");
		await fs.mkdir(bin);
		// Only these programs are on PATH, so a `gh` or `glab` of the machine is never used.
		for (const name of ["git", "cat", "sleep"]) await fs.symlink(Bun.which(name)!, path.join(bin, name));
		git("init", "-q");
		git("remote", "add", "origin", "https://github.com/owner/repo.git");
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "fork-rpc-agent.ts"), directory],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", PATH: bin },
		});
	});

	afterEach(async () => {
		await client.stop();
		await temp.remove();
	});

	test("lists open GitHub items of both kinds, newest update first, and records nothing in the session", async () => {
		await fakeGh(`${REPO_VIEW}
"pr list") ${json([row(7, "Add list", "2026-01-02T00:00:00Z", { isDraft: true })])}
"issue list") ${json([row(9, "Newest", "2026-01-03T00:00:00Z"), row(3, "Oldest", "2026-01-01T00:00:00Z", { author: null })])}`);
		await client.start();
		const before = await client.getEntries();

		const list = await client.getForgeItems();
		expect(list).toMatchObject({ forge: "github", repo: "owner/repo" });
		expect(list.items.map(item => [item.kind, item.number, item.state, item.isDraft, item.author])).toEqual([
			["issue", 9, "open", false, "octocat"],
			["pr", 7, "open", true, "octocat"],
			["issue", 3, "open", false, undefined],
		]);
		expect(await calls("gh")).toContain("pr list --repo owner/repo --state open --limit 50 --json");
		expect(await calls("gh")).not.toContain("--search");
		expect(await client.getEntries()).toEqual(before);
	}, 30_000);

	test("passes the query, state and limit on, and answers an unmatched query with an empty list", async () => {
		await fakeGh(`${REPO_VIEW}\n*) echo '[]' ;;`);
		await client.start();

		expect(await client.getForgeItems({ query: " crash label:bug ", state: "all", limit: 5 })).toEqual({
			forge: "github",
			repo: "owner/repo",
			items: [],
		});
		for (const kind of ["pr", "issue"]) {
			expect(await calls("gh")).toContain(
				`${kind} list --repo owner/repo --state all --limit 5 --search crash label:bug --json`,
			);
		}
	}, 30_000);

	test("keeps closed items out of an open list when the query makes gh return them", async () => {
		await fakeGh(`${REPO_VIEW}
"pr list") ${json([row(7, "Merged", "2026-01-02T00:00:00Z", { state: "MERGED" })])}
"issue list") ${json([row(3, "Closed", "2026-01-01T00:00:00Z", { state: "CLOSED" }), row(4, "Open", "2026-01-01T00:00:00Z")])}`);
		await client.start();

		const numbers = async (state: "open" | "all") =>
			(await client.getForgeItems({ query: "is:closed", state })).items.map(item => item.number);
		expect(await numbers("open")).toEqual([4]);
		expect(await numbers("all")).toEqual([7, 3, 4]);
	}, 30_000);

	test("leaves out issues a repository has disabled, but fails when a kind fails for another reason", async () => {
		await fakeGh(`${REPO_VIEW}
"pr list") ${json([row(7, "Add list", "2026-01-02T00:00:00Z")])}
"issue list") if [ -e "${bin}/offline" ]; then echo "error connecting to api.github.com" >&2; else echo "the 'owner/repo' repository has disabled issues" >&2; fi; exit 1 ;;`);
		await client.start();

		expect((await client.getForgeItems()).items.map(item => item.number)).toEqual([7]);
		await Bun.write(path.join(bin, "offline"), "");
		expect(await rejectionOf(client.getForgeItems())).toMatchObject({
			message: expect.stringContaining("error connecting to api.github.com"),
			code: undefined,
		});
	}, 30_000);

	test("lists GitLab merge requests and issues when no remote is on GitHub", async () => {
		git("remote", "set-url", "origin", "https://gitlab.com/group/sub/project.git");
		await fakeCli("gh", GH_UNKNOWN_HOST);
		const item = (iid: number, state: string, updated_at: string, extra: object = {}) => ({
			iid,
			title: `Item ${iid}`,
			state,
			author: { username: "tanuki" },
			updated_at,
			web_url: `https://gitlab.com/group/sub/project/-/issues/${iid}`,
			...extra,
		});
		await fakeCli(
			"glab",
			`case "$*" in
"repo view"*) ${json({ web_url: "https://gitlab.com/group/sub/project" })}
*merge_requests*) ${json([item(4, "merged", "2026-01-02T00:00:00.000Z"), item(5, "opened", "2026-01-01T00:00:00.000Z", { draft: true })])}
*issues*) if [ -e "${bin}/forbidden" ]; then echo "glab: 403 Forbidden (HTTP 403)" >&2; exit 1; fi
${json([item(4, "closed", "2026-01-03T00:00:00.000Z")])}
esac`,
		);
		await client.start();

		const list = await client.getForgeItems({ state: "all", limit: 1 });
		expect(list).toMatchObject({ forge: "gitlab", repo: "gitlab.com/group/sub/project" });
		// The limit counts per kind, and both kinds may use the same number.
		expect(list.items.map(entry => [entry.kind, entry.number, entry.state])).toEqual([
			["issue", 4, "closed"],
			["mr", 4, "merged"],
		]);
		// GitLab forbids the list of a feature the project turned off.
		await Bun.write(path.join(bin, "forbidden"), "");
		expect((await client.getForgeItems({ state: "all" })).items.map(entry => entry.kind)).toEqual(["mr", "mr"]);
	}, 30_000);

	test("lists the new repository's items when a GitHub origin changes between calls", async () => {
		const listForRepo = (kind: "pr" | "issue") => {
			const number = kind === "pr" ? 7 : 9;
			const updatedAt = kind === "pr" ? "2026-01-02T00:00:00Z" : "2026-01-03T00:00:00Z";
			const noun = kind === "pr" ? "pull" : "issues";
			return (
				`"${kind} list") repo=""; prev=""; for arg in "$@"; do if [ "$prev" = "--repo" ]; then repo="$arg"; fi; prev="$arg"; done; ` +
				`cat <<JSON\n[{"number":${number},"title":"${kind} in $repo","state":"OPEN","author":{"login":"octocat"},"updatedAt":"${updatedAt}","url":"https://github.com/$repo/${noun}/${number}"${kind === "pr" ? ',"isDraft":false' : ""}}]\nJSON\n;;`
			);
		};
		git("remote", "set-url", "origin", "https://github.com/owner/first.git");
		await fakeGh(`"repo view") url=$(git config --get remote.origin.url); echo "\${url%.git}" ;;
${listForRepo("pr")}
${listForRepo("issue")}`);
		await client.start();

		const first = await client.getForgeItems();
		git("remote", "set-url", "origin", "https://github.com/owner/second.git");
		const second = await client.getForgeItems();

		expect(first).toMatchObject({ forge: "github", repo: "owner/first" });
		expect(first.items.map(item => [item.title, item.url])).toEqual([
			["issue in owner/first", "https://github.com/owner/first/issues/9"],
			["pr in owner/first", "https://github.com/owner/first/pull/7"],
		]);
		expect(second).toMatchObject({ forge: "github", repo: "owner/second" });
		expect(second.items.map(item => [item.title, item.url])).toEqual([
			["issue in owner/second", "https://github.com/owner/second/issues/9"],
			["pr in owner/second", "https://github.com/owner/second/pull/7"],
		]);
	}, 30_000);

	test("lists the new repository's items when a self-managed GitLab origin moves to another host", async () => {
		git("remote", "set-url", "origin", "https://gitlab-a.example/group/first.git");
		await fakeCli("gh", GH_UNKNOWN_HOST);
		await fakeCli(
			"glab",
			`case "$*" in
"repo view"*)
url=$(git config --get remote.origin.url)
rest=\${url#https://}
host=\${rest%%/*}
projectPath=\${rest#*/}
cat <<JSON
{"web_url":"https://$host/\${projectPath%.git}"}
JSON
;;
*merge_requests*|*issues*)
host=$3
origin=$(git config --get remote.origin.url)
rest=\${origin#https://}
originHost=\${rest%%/*}
projectPath=\${rest#*/}
projectPath=\${projectPath%.git}
if [ "$host" != "$originHost" ]; then echo "queried $host, expected $originHost" >&2; exit 1; fi
case "$*" in
*merge_requests*) endpoint=merge_requests; iid=4; label=MR; updated=2026-01-02T00:00:00.000Z ;;
*) endpoint=issues; iid=9; label=Issue; updated=2026-01-03T00:00:00.000Z ;;
esac
cat <<JSON
[{"iid":$iid,"title":"$label in $projectPath","state":"opened","author":{"username":"tanuki"},"updated_at":"$updated","web_url":"https://$host/$projectPath/-/$endpoint/$iid"}]
JSON
;;
esac`,
		);
		// GITLAB_TOKEN may go only to a trusted host; a self-managed checkout host is trusted from the current origin.
		await client.stop();
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "fork-rpc-agent.ts"), temp.path()],
			cwd: temp.path(),
			env: {
				PI_CODING_AGENT_DIR: temp.path(),
				PI_NO_TITLE: "1",
				PATH: bin,
				GITLAB_TOKEN: "test-token",
				GLAB_CONFIG_DIR: path.join(temp.path(), "glab-config"),
			},
		});
		await client.start();

		const first = await client.getForgeItems();
		git("remote", "set-url", "origin", "https://gitlab-b.example/group/second.git");
		const second = await client.getForgeItems();

		expect(first).toMatchObject({ forge: "gitlab", repo: "gitlab-a.example/group/first" });
		expect(first.items.map(item => [item.title, item.url])).toEqual([
			["Issue in group/first", "https://gitlab-a.example/group/first/-/issues/9"],
			["MR in group/first", "https://gitlab-a.example/group/first/-/merge_requests/4"],
		]);
		expect(second).toMatchObject({ forge: "gitlab", repo: "gitlab-b.example/group/second" });
		expect(second.items.map(item => [item.title, item.url])).toEqual([
			["Issue in group/second", "https://gitlab-b.example/group/second/-/issues/9"],
			["MR in group/second", "https://gitlab-b.example/group/second/-/merge_requests/4"],
		]);
	}, 30_000);

	test("says why there is no list", async () => {
		await client.start();

		expect(await rejectionOf(client.getForgeItems())).toMatchObject({
			code: "cli_missing",
			message: expect.stringContaining("GitHub CLI (gh) is not installed"),
		});
		git("remote", "remove", "origin");
		expect(await rejectionOf(client.getForgeItems())).toMatchObject({ code: "no_repository" });
	}, 30_000);

	const GITHUB = "git@github.com:owner/repo.git";
	const GITLAB = "https://gitlab.com/group/project.git";
	const ELSEWHERE = "https://codeberg.org/owner/repo.git";

	/** `gh` and `glab` are script bodies; `undefined` leaves the CLI out. */
	test.each([
		["a signed-out gh on GitHub", GITHUB, GH_SIGNED_OUT, GLAB_UNKNOWN_HOST, "signed_out", "gh auth login"],
		["a gh without a token in CI", GITHUB, GH_SIGNED_OUT_IN_CI, undefined, "signed_out", "set the GH_TOKEN"],
		["a wrong GH_HOST on GitHub without glab", GITHUB, GH_HOST_MISMATCH, undefined, "no_repository", "GH_HOST"],
		["a missing glab on GitLab with a signed-out gh", GITLAB, GH_SIGNED_OUT, undefined, "cli_missing", "(glab)"],
		[
			"a wrong GITLAB_HOST on GitLab without gh",
			GITLAB,
			undefined,
			GITLAB_HOST_MISMATCH,
			"no_repository",
			"GITLAB_HOST",
		],
		["an unknown host", ELSEWHERE, GH_UNKNOWN_HOST, GLAB_UNKNOWN_HOST, "no_repository", "gh knows"],
		[
			"an unknown host with a signed-out gh",
			ELSEWHERE,
			GH_SIGNED_OUT,
			GLAB_UNKNOWN_HOST,
			"no_repository",
			"glab knows",
		],
		[
			"an unknown host with GH_ENTERPRISE_TOKEN set",
			ELSEWHERE,
			GH_HOST_UNSET,
			GLAB_UNKNOWN_HOST,
			"no_repository",
			"GH_HOST",
		],
	] as const)(
		"reports %s",
		async (_label, remote, gh, glab, code, advice) => {
			git("remote", "set-url", "origin", remote);
			if (gh) await fakeCli("gh", gh);
			if (glab) await fakeCli("glab", glab);
			await client.start();

			expect(await rejectionOf(client.getForgeItems())).toMatchObject({
				code,
				message: expect.stringContaining(advice),
			});
		},
		30_000,
	);

	test("answers other commands and overlapping requests while a slow list is running", async () => {
		await fakeGh(`${REPO_VIEW}
*) case "$*" in *slow*) while [ ! -e "${bin}/release" ]; do sleep 0.02; done ;; esac
case "$*" in "pr list"*slow*) ${json([row(1, "Slow", "2026-01-01T00:00:00Z")])} "pr list"*) ${json([row(2, "Fast", "2026-01-01T00:00:00Z")])} *) echo '[]' ;; esac ;;`);
		await client.start();

		const slow = client.getForgeItems({ query: "slow" });
		expect((await client.getForgeItems({ query: "fast" })).items.map(item => item.title)).toEqual(["Fast"]);
		await client.getState();
		await Bun.write(path.join(bin, "release"), "");
		expect((await slow).items.map(item => item.title)).toEqual(["Slow"]);
	}, 30_000);

	test("rejects a limit and a state it cannot honor", async () => {
		await client.start();
		for (const options of [{ limit: 0 }, { limit: 1001 }, { limit: 1.5 }]) {
			expect(await rejectionOf(client.getForgeItems(options))).toMatchObject({
				message: expect.stringContaining("`limit`"),
			});
		}
		expect(await rejectionOf(client.getForgeItems({ state: "closed" as "all" }))).toMatchObject({
			message: expect.stringContaining("`state`"),
		});
	}, 30_000);
});
