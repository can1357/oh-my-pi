import { describe, expect, it } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { presentSessionChanges } from "../../../../src/cli/session-changes-tui";
import type {
	ChangedFile,
	ChangeGroup,
	ChangeScope,
	SessionChanges,
	SessionCommit,
} from "../../../../src/session/session-changes/types";
import type { ChangesAppModel } from "../../../../src/ui/apps/session-changes";
import { diffSides } from "../../../../src/ui/apps/session-changes/app-model";
import { isLoading } from "../../../../src/ui/apps/session-changes/store";
import { ensureTheme } from "../../../../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "../../../helpers/mode-terminal";
import { nativeShell } from "../../../helpers/native-shell";
import { usePlatformEnv } from "../../../helpers/ucodingagen14";

const setPlatform = usePlatformEnv();

const file = (path: string, agents: string[], extra: Partial<ChangedFile> = {}): ChangedFile => ({
	path,
	status: "modified",
	added: 2,
	removed: 1,
	agents,
	...extra,
});

function group(id: string, files: ChangedFile[], extra: Partial<ChangeGroup> = {}): ChangeGroup {
	const agents = [...new Set(files.flatMap(item => item.agents))];
	return { id, repo: "shop", worktree: `/work/${id}`, agents, files, state: "ready", recordedOnly: false, ...extra };
}

const alpha = group("alpha", [file("src/cart.ts", ["Main"]), file("src/price.ts", ["Tester"])], { branch: "main" });
const beta = group("beta", [file("docs/intro.md", ["Writer"])], { repo: "site" });
const remote = group("gamma", [], {
	host: "build-box",
	repo: "engine",
	agents: ["Tester"],
	state: "remote-unopened",
	recordedOnly: true,
});

const commit = (id: string, subject: string, extra: Partial<SessionCommit> = {}): SessionCommit => ({
	id,
	subject,
	time: Date.UTC(2030, 0, 2),
	...extra,
});

/** A whole-file diff that changes one line, naming what was asked for. */
const patch = (text: string): string => `--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n top\n-old\n+${text}\n`;
const nameOf = (scope: ChangeScope): string => (typeof scope === "string" ? scope : scope.commit);

/** Groups arrive when the test says so, and every other answer can be held back. */
class FakeChanges implements SessionChanges {
	unread = 0;
	readonly asked: string[] = [];
	readonly signals: AbortSignal[] = [];
	#queue: ChangeGroup[] = [];
	#ended = false;
	#failure: Error | undefined;
	#wake = Promise.withResolvers<void>();
	answers: Partial<Pick<SessionChanges, "openRemote" | "files" | "diff" | "commits">> = {};

	arrive(...groups: ChangeGroup[]): void {
		this.#queue.push(...groups);
		this.#wake.resolve();
	}
	end(): void {
		this.#ended = true;
		this.#wake.resolve();
	}
	/** Makes the running read, or the next one, fail. */
	fail(message: string): void {
		this.#failure = new Error(message);
		this.#wake.resolve();
	}
	async *groups(signal: AbortSignal): AsyncIterable<ChangeGroup> {
		this.signals.push(signal);
		while (!signal.aborted) {
			const next = this.#queue.shift();
			if (next) yield next;
			else if (this.#failure) {
				const failure = this.#failure;
				this.#failure = undefined;
				throw failure;
			} else if (this.#ended) return;
			else {
				this.#wake = Promise.withResolvers();
				await this.#wake.promise;
			}
		}
	}
	#ask(what: string, signal: AbortSignal): void {
		this.asked.push(what);
		this.signals.push(signal);
	}
	async openRemote(id: string, signal: AbortSignal): Promise<ChangeGroup> {
		this.#ask(`open ${id}`, signal);
		return this.answers.openRemote!(id, signal);
	}
	async files(id: string, scope: ChangeScope, signal: AbortSignal): Promise<ChangedFile[]> {
		this.#ask(`files ${id} ${nameOf(scope)}`, signal);
		return this.answers.files?.(id, scope, signal) ?? [file(`${nameOf(scope)}.ts`, [])];
	}
	async diff(id: string, scope: ChangeScope, path: string, signal: AbortSignal): Promise<string> {
		this.#ask(`diff ${id} ${nameOf(scope)} ${path}`, signal);
		return this.answers.diff?.(id, scope, path, signal) ?? patch(`${nameOf(scope)} of ${path}`);
	}
	async commits(id: string, signal: AbortSignal): Promise<SessionCommit[]> {
		this.#ask(`commits ${id}`, signal);
		return (
			this.answers.commits?.(id, signal) ?? [
				commit("1111111aaaa", "Add the cart", { agent: "Tester" }),
				commit("2222222bbbb", "Earlier work"),
			]
		);
	}
}

interface Screen {
	readonly term: ModeTerminal;
	readonly app: ChangesAppModel;
	readonly changes: FakeChanges;
	readonly closed: Promise<void>;
	/** Wait until the screen shows every one of `texts`. */
	shows(...texts: string[]): Promise<void>;
}

async function withScreen(run: (screen: Screen) => Promise<void>, columns = 140): Promise<void> {
	ensureTheme();
	const term = createModeTerminal({ columns, rows: 34 });
	const shell = term.frame.shell;
	await term.start();
	const changes = new FakeChanges();
	const closed = presentSessionChanges(shell, changes);
	const view = shell.overlays.top()!.node.children()[0]!;
	const app = (view.props() as { term: { app: ChangesAppModel } }).term.app;
	const shows = (...texts: string[]): Promise<void> =>
		term.waitFor(screen => texts.every(text => screen.some(row => row.includes(text))));
	try {
		await run({ term, app, changes, closed, shows });
	} finally {
		app.quit();
		await closed;
		await shell.stop();
		shell.surface.dispose();
		term.dispose();
	}
}

const selectedKey = (app: ChangesAppModel): string | undefined => app.sidebar.selected()?.key;

/** Move down until the selected row is `kind` (for a file or folder row, `entry`). */
function moveTo(screen: Screen, kind: string): void {
	screen.term.press("home");
	for (let i = 0; i < 60 && screen.app.sidebar.selected()?.kind !== kind; i++) screen.term.press("down");
	expect(screen.app.sidebar.selected()?.kind).toBe(kind as never);
}

it("opens before anything was read and says when no change was recorded", () =>
	withScreen(async ({ term, changes, shows }) => {
		await shows("Reading the session…");
		changes.end();
		await shows("No changes recorded in this session");
		expect(term.text()).not.toContain("Pick a file");
	}));

it("says why the session could not be read, not that it changed nothing", () =>
	withScreen(async ({ term, changes, shows }) => {
		changes.fail("journal is locked");
		await shows("The session could not be read: journal is locked");
		expect(term.text()).not.toContain("No changes recorded");
		changes.arrive(alpha);
		changes.end();
		term.press("r");
		await shows("session of src/cart.ts");
	}));

it("lists every group that arrived before the session could not be read further", () =>
	withScreen(async ({ changes, shows }) => {
		changes.arrive(alpha, beta);
		changes.fail("journal is locked");
		await shows("journal is locked", "cart.ts", "intro.md");
	}));

it("no longer shows why the session could not be read once a refresh has read it", () =>
	withScreen(async ({ term, changes, shows }) => {
		changes.arrive(alpha);
		changes.fail("journal is locked");
		await shows("journal is locked", "session of src/cart.ts");
		changes.arrive(alpha);
		changes.end();
		term.press("r");
		await term.waitFor(screen => !screen.some(row => row.includes("journal is locked")));
	}));

it("does not claim to be complete when a transcript could not be read", async () => {
	for (const groups of [[], [alpha]]) {
		await withScreen(async ({ term, changes, shows }) => {
			changes.unread = 1;
			changes.arrive(...groups);
			changes.end();
			await shows(
				"1 transcript could not be read",
				...(groups.length > 0 ? ["recorded edits"] : ["No changes found"]),
			);
			expect(term.text()).not.toContain("No changes recorded");
		});
	}
});

it("lists files outside any repository under a heading of their own", () =>
	withScreen(async ({ changes, shows }) => {
		changes.arrive(group("loose", [file("/srv/notes/plan.txt", ["Main"])], { repo: undefined, worktree: undefined }));
		changes.end();
		await shows("Outside a repository", "plan.txt", "session of /srv/notes/plan.txt");
	}));

it.each([
	["win32", undefined, "C:\\Users\\ann\\garden-red", "garden-red"],
	["win32", undefined, "C:/Users/ann/garden-red", "garden-red"],
	["win32", undefined, "D:\\", "D:\\"],
	["win32", "build-box", "/srv/garden-red", "garden-red"],
	["win32", "build-box", "/srv/red\\blue", "red\\blue"],
	["linux", undefined, "/work/garden-red", "garden-red"],
	["linux", undefined, "/work/red\\blue", "red\\blue"],
	["linux", "build-box", "/srv/garden-red/", "garden-red"],
] as const)("names a worktree by its folder on %s, host %s: %s", (platform, host, worktree, label) =>
	withScreen(async ({ app, changes, shows }) => {
		setPlatform(platform);
		changes.arrive(group("red", [file("a.ts", ["Main"])], { worktree, host }));
		changes.end();
		await shows(host ?? "a.ts");
		if (host !== undefined) app.sidebar.pick(`host:${host}`, true);
		const row = app.sidebar.rows().find(item => item.kind === "worktree");
		expect(row).toMatchObject({ label, path: worktree });
	}),
);

it("lists Windows files outside any repository under their folders", () =>
	withScreen(async ({ app, changes, shows }) => {
		setPlatform("win32");
		const name = "D:\\notes\\plan.txt";
		changes.arrive(group("loose", [file(name, ["Main"])], { repo: undefined, worktree: undefined }));
		changes.end();
		await shows("D:/notes", `session of ${name}`);
		expect(app.currentFile()?.path).toBe("D:/notes/plan.txt");
	}));

it("lists two repositories of one name apart, each with its folder", () =>
	withScreen(async ({ app, changes, shows }) => {
		const app1 = group("one", [file("a.ts", ["Main"])], { repo: "app", repoRoot: "/work/client/app" });
		const app2 = group("two", [file("b.ts", ["Main"])], { repo: "app", repoRoot: "/work/server/app" });
		changes.arrive(app1, app2, { ...app1, id: "three" }, { ...beta, repoRoot: "/work/site" });
		changes.end();
		await shows("app /work/client", "app /work/server", "site");
		const repos = app.sidebar.rows().filter(row => row.kind === "repo");
		expect(repos.map(row => [row.label, row.parent, row.counts.files])).toEqual([
			["app", "/work/client", 2],
			["app", "/work/server", 1],
			["site", undefined, 1],
		]);
	}));

it("keeps the selected file, its place on the screen and its diff whichever group arrives next", async () => {
	const late = group("early", [file("a/one.ts", ["Main"]), file("a/two.ts", ["Main"])], { repo: "shop" });
	for (const rest of [
		[beta, remote, late],
		[late, remote, beta],
	]) {
		await withScreen(async ({ term, app, changes, shows }) => {
			changes.arrive(alpha);
			await shows("session of src/cart.ts");
			term.press("down");
			await shows("session of src/price.ts");
			const key = selectedKey(app);
			const row = term.screen().findIndex(line => line.includes("▎"));
			for (const next of rest) changes.arrive(next);
			changes.end();
			await shows("build-box", "site", "one.ts");
			expect(selectedKey(app)).toBe(key);
			expect(term.screen().findIndex(line => line.includes("▎"))).toBe(row);
			expect(changes.asked.filter(ask => ask.startsWith("diff"))).toHaveLength(2);
			expect(app.currentFile()?.path).toBe("src/price.ts");
		});
	}
});

it("lists only the picked worker's files, and all again", () =>
	withScreen(async screen => {
		const { term, app, changes, shows } = screen;
		changes.arrive(alpha, beta, remote);
		changes.end();
		await shows("cart.ts", "price.ts", "intro.md", "Main, Tester");
		term.press("f");
		await shows("Show changes by", "All workers", "Writer");
		while (!(selectedKey(app) ?? "").endsWith(":Tester")) term.press("down");
		term.press("enter");
		await shows("Worker Tester", "price.ts", "build-box", "session of src/price.ts");
		const rows = term.screen().join("\n");
		expect(rows).not.toContain("cart.ts");
		expect(rows).not.toContain("intro.md");
		expect(rows).toContain("1 file ");
		term.press("f");
		await shows("Show changes by");
		term.press("escape");
		await shows("Worker Tester", "price.ts");
		term.press("f");
		term.press("home");
		term.press("enter");
		await shows("Worker All", "cart.ts", "intro.md");
	}));

it("shows the first file once the worker list closes that was opened before anything was read", () =>
	withScreen(async ({ term, app, changes, shows }) => {
		term.press("f");
		await shows("Show changes by", "Reading the session…");
		changes.arrive(alpha);
		changes.end();
		await shows("Tester");
		term.press("escape");
		await shows("session of src/cart.ts");
		expect(app.currentFile()?.path).toBe("src/cart.ts");
	}));

it("says how many commits a worker filter hides because their worker is unknown", () =>
	withScreen(async ({ term, app, changes, shows }) => {
		changes.answers.commits = async () => [commit("3333333cccc", "Whose is this")];
		changes.arrive(alpha);
		changes.end();
		await shows("cart.ts");
		app.sidebar.setScope("commits");
		await shows("Whose is this");
		// Nothing known is nothing claimed: neither a mark nor a word about the worker.
		expect(term.text()).not.toMatch(/●|○|unknown/);
		term.press("f");
		term.press("down");
		term.press("enter");
		await shows("1 commit hidden: worker unknown");
	}));

it("says in the diff pane that the worker filter hides everything Git lists", () =>
	withScreen(async ({ term, app, changes, shows }) => {
		changes.answers.commits = async () => [commit("3333333cccc", "Whose is this")];
		changes.arrive(alpha);
		changes.end();
		await shows("cart.ts");
		term.press("f");
		while (!(selectedKey(app) ?? "").endsWith(":Tester")) term.press("down");
		term.press("enter");
		await shows("Worker Tester", "session of src/price.ts");
		app.sidebar.setScope("uncommitted");
		await term.waitFor(() => left(term).includes("1 file hidden: worker unknown"));
		expect(term.text()).not.toContain("Pick a file");
		app.sidebar.setScope("commits");
		await term.waitFor(() => left(term).includes("1 commit hidden: worker unknown"));
		expect(term.text()).not.toContain("Open a commit");
		// The sidebar has no note for what another worker is known to have made.
		changes.answers.files = async () => [file("a.ts", ["Main"])];
		app.sidebar.setScope("branch");
		await term.waitFor(() => left(term).includes("No files by Tester"));
	}));

it("blames the worker filter for hidden commits only when it leaves no recorded file of the folder", () =>
	withScreen(async ({ term, app, changes, shows }) => {
		const withFile = { ...remote, files: [file("src/x.ts", ["Tester"])] };
		const without = { ...remote, id: "delta", worktree: "/work/delta" };
		changes.answers.commits = async () => [commit("3333333cccc", "Whose is this")];
		changes.answers.openRemote = async id => ({ ...(id === "gamma" ? withFile : without), state: "ready" });
		changes.arrive(withFile, without);
		changes.end();
		await shows("build-box");
		app.sidebar.worker.set("Tester");
		for (const id of ["gamma", "delta"]) {
			app.sidebar.selectGroup(id);
			app.sidebar.pick(`open:${id}`, true);
			await term.waitFor(() => app.store.entries.peek().get(id)?.commits?.value !== undefined);
		}
		await term.waitFor(() => left(term).includes("1 commit hidden: worker unknown"));
		app.sidebar.selectGroup("gamma");
		await term.waitFor(() => left(term).includes("session of src/x.ts"));
		// Folded, it lists no file; neither the filter nor a closed commit is the reason.
		app.sidebar.pick("group:gamma", false);
		await term.waitFor(() => !left(term).includes("session of src/x.ts"));
		expect(left(term)).toContain("No file selected");
		app.sidebar.worker.set(null);
		app.sidebar.selectGroup("delta");
		await term.waitFor(() => left(term).includes("Open a commit to see its changes"));
		app.sidebar.selectGroup("gamma");
		await term.waitFor(() => left(term).includes("session of src/x.ts"));
		app.sidebar.pick("group:gamma", false);
		await term.waitFor(() => left(term).includes("No file selected"));
	}));

it("does not blame the worker filter for a file in a folder inside the selected one", () =>
	withScreen(async ({ term, app, changes, shows }) => {
		const outer = { ...remote, worktree: "/work/engine" };
		const inner = { ...remote, id: "part", worktree: "/work/engine/part", files: [file("x.ts", ["Tester"])] };
		changes.answers.commits = async () => [commit("3333333cccc", "Whose is this")];
		changes.answers.openRemote = async () => ({ ...outer, state: "ready" });
		changes.arrive(outer, inner);
		changes.end();
		await shows("build-box");
		app.sidebar.worker.set("Tester");
		app.sidebar.selectGroup("gamma");
		app.sidebar.pick("open:gamma", true);
		await shows("1 commit hidden: worker unknown", "Folders inside (1)");
		for (const key of ["group:gamma", "bundle:inside:gamma"]) {
			app.sidebar.selectGroup("gamma");
			app.sidebar.pick(key, false);
			await term.waitFor(() => left(term).includes("No file selected"));
		}
	}));

it("compares the selected worktree in each scope, one commit at a time", () =>
	withScreen(async screen => {
		const { term, changes, shows } = screen;
		changes.arrive(alpha, beta);
		changes.end();
		await shows("session of src/cart.ts");
		term.press("s");
		await shows("uncommitted of uncommitted.ts", "intro.md");
		term.press("s");
		await shows("branch of branch.ts");
		term.press("s");
		await shows("● Add the cart", "Earlier work", "Tester");
		expect(changes.asked.some(ask => ask.startsWith("files alpha 1111"))).toBe(false);
		moveTo(screen, "commit");
		term.press("enter");
		await shows("1111111aaaa of 1111111aaaa.ts");
		term.press("down");
		term.press("down");
		term.press("enter");
		await shows("2222222bbbb of 2222222bbbb.ts");
		expect(term.text()).not.toContain("1111111aaaa.ts");
		expect(changes.asked.filter(ask => ask.includes("beta"))).toEqual([]);
	}));

it("asks a host only when one of its folders is opened, shows why that failed, and tries again", () =>
	withScreen(async screen => {
		const { term, app, changes, shows } = screen;
		changes.arrive(remote);
		changes.end();
		await shows("build-box", "1 folder", "0 files", "recorded edits");
		for (const kind of ["host", "bundle", "worktree"]) {
			moveTo(screen, kind);
			term.press("enter");
			await term.settle();
		}
		await shows("Other folders used over SSH (1)", "gamma", "Edits made by commands over SSH", "Open on build-box");
		expect(changes.asked).toEqual([]);

		let answer = Promise.withResolvers<ChangeGroup>();
		changes.answers.openRemote = () => answer.promise;
		moveTo(screen, "open");
		term.press("enter");
		await shows("Connecting to build-box…");
		term.press("enter");
		// Input behind an Enter is delivered on the next event-loop turn.
		await term.settle();
		expect(changes.asked).toEqual(["open gamma"]);
		answer.resolve({ ...remote, state: "unavailable", reason: "build-box did not answer" });
		await shows("build-box did not answer", "Try build-box again");

		answer = Promise.withResolvers();
		moveTo(screen, "open");
		term.press("enter");
		await shows("Connecting to build-box…");
		answer.resolve({ ...remote, state: "ready", branch: "fix/pump" });
		await shows("fix/pump", "Latest commits on fix/pump", "Add the cart", "Earlier work");
		expect(changes.asked.slice(0, 3)).toEqual(["open gamma", "open gamma", "commits gamma"]);
		expect(app.sidebar.selectedGroup()?.group.id).toBe("gamma");
	}));

/** A folder some command used on `host`. */
const folder = (host: string, worktree: string, files: ChangedFile[] = []): ChangeGroup => ({
	...remote,
	id: `${host}:${worktree}`,
	host,
	repo: worktree.slice(worktree.lastIndexOf("/") + 1),
	worktree,
	files,
	agents: ["Tester", ...files.flatMap(item => item.agents)],
});

it("opens one folder at a time, and shows a worktree reached through two folders once", () =>
	withScreen(async ({ term, app, changes, shows }) => {
		const top = folder("build-box", "/srv/engine");
		const deep = folder("build-box", "/srv/engine/src", [file("pump.py", ["Tester"])]);
		const other = folder("build-box", "/srv/other");
		const answers = new Map<string, PromiseWithResolvers<ChangeGroup>>();
		changes.answers.openRemote = id => {
			const answer = Promise.withResolvers<ChangeGroup>();
			answers.set(id, answer);
			return answer.promise;
		};
		const openFolder = async (item: ChangeGroup): Promise<void> => {
			app.sidebar.selectGroup(item.id);
			app.sidebar.pick(`open:${item.id}`, true);
			await shows("Connecting to build-box…");
		};
		changes.arrive(top, deep, other);
		changes.end();
		await shows("build-box", "3 folders");
		await openFolder(other);
		const first = changes.signals.at(-1)!;
		await openFolder(top);
		expect(first.aborted).toBe(true);
		answers.get(top.id)!.resolve({ ...top, state: "ready", branch: "trunk" });
		await shows("Latest commits on trunk");

		await openFolder(deep);
		answers
			.get(deep.id)!
			.resolve({ ...deep, worktree: top.worktree, repo: "engine", state: "ready", branch: "trunk" });
		await shows("2 folders");
		expect(app.sidebar.selectedGroup()?.group.id).toBe(top.id);
		expect(app.sidebar.rows().filter(row => row.kind === "worktree" && row.label === "engine")).toHaveLength(1);
		// What was recorded in the second folder stays, with its own diff.
		expect(term.text()).toContain("pump.py");
		app.sidebar.pick(app.sidebar.selectedFiles()[0]!.key, false);
		await shows("session of pump.py");
		expect(changes.asked.filter(ask => ask.startsWith("commits"))).toEqual([`commits ${top.id}`]);
	}));

it("names the workers in a listed worktree once another of its folders is opened", () =>
	withScreen(async ({ app, changes, shows }) => {
		const top = folder("build-box", "/srv/engine");
		const linked = folder("build-box", "/srv/current", [file("pump.py", ["Tester"])]);
		let known: string[] = [];
		changes.answers.files = async () => [file("pump.py", known)];
		changes.answers.openRemote = async id => ({
			...(id === top.id ? top : linked),
			worktree: top.worktree,
			state: "ready",
		});
		changes.arrive(top, linked);
		changes.end();
		await shows("2 folders");
		app.sidebar.selectGroup(top.id);
		app.sidebar.pick(`open:${top.id}`, true);
		await shows("Latest commits");
		app.sidebar.setScope("uncommitted");
		await shows("uncommitted of pump.py");
		app.sidebar.worker.set("Tester");
		await shows("1 file hidden: worker unknown");
		known = ["Tester"];
		app.sidebar.selectGroup(linked.id);
		app.sidebar.pick(`open:${linked.id}`, true);
		await shows("1 folder", "uncommitted of pump.py");
		expect(app.sidebar.selectedFiles().map(item => [item.groupId, item.scope])).toEqual([[top.id, "uncommitted"]]);
	}));

for (const columns of [140, 80]) {
	it(`keeps a session with 500 remote folders on three hosts to a few rows at ${columns} columns`, () =>
		withScreen(async ({ term, app, changes, shows }) => {
			const hosts = ["build-box", "lab", "print-room"];
			const folders = Array.from({ length: 500 }, (_, i) => {
				const base = `/srv/project${i % 60}`;
				const files = i % 10 === 0 ? [file(`edited${i}.py`, [i % 20 === 0 ? "Tester" : "Writer"])] : [];
				return folder(hosts[i % 3]!, i < 60 ? base : `${base}/part${i}`, files);
			});
			changes.arrive(alpha);
			await shows("cart.ts", "session of");
			const key = selectedKey(app);
			const row = term.screen().findIndex(line => line.includes("▎"));
			let redraws = 0;
			const stop = createRoot(dispose => {
				effect(() => {
					app.store.entries();
					redraws++;
				});
				return dispose;
			});
			for (const item of folders) {
				changes.arrive(item);
				await Promise.resolve();
			}
			changes.arrive({ ...group("old", [file("gone.ts", ["Writer"])]), state: "unavailable", reason: "Deleted" });
			changes.end();
			await shows("build-box", "lab", "167 folders", "print-room", "166 folders", "Deleted folders (1)");
			stop();
			expect(redraws).toBeLessThan(10);
			expect(term.text()).toContain("recorded edits");
			expect(selectedKey(app)).toBe(key);
			expect(term.screen().findIndex(line => line.includes("▎"))).toBe(row);
			const kinds = app.sidebar.rows().map(item => item.kind);
			expect(kinds.slice(-4)).toEqual(["host", "host", "host", "bundle"]);
			expect(term.text()).not.toContain("gone.ts");

			app.sidebar.pick("host:lab", false);
			// Wrapped where it is narrow: the count is never cut off.
			await term.waitFor(screen =>
				/Other folders used over\s+SSH \(\d+\)/.test(
					screen.map(line => line.slice(columns === 80 ? 50 : 98)).join(" "),
				),
			);
			const inHost = app.sidebar.rows().filter(item => item.kind === "worktree" && item.groupId.startsWith("lab"));
			// Only outermost folders, and those with recorded files somewhere in them.
			expect(inHost.length).toBeGreaterThan(0);
			expect(inHost.every(item => item.kind === "worktree" && /^project\d+$/.test(item.label))).toBe(true);
			expect(changes.asked.filter(ask => ask.startsWith("open"))).toEqual([]);

			app.sidebar.worker.set("Writer");
			const counts = app.sidebar.rows().flatMap(item => (item.kind === "host" ? [item.counts.files] : []));
			expect(counts.reduce((sum, count) => sum + count, 0)).toBe(25);
			expect(Math.max(...term.screen().map(line => Bun.stringWidth(line)))).toBeLessThanOrEqual(columns);
		}, columns));
}

it("keeps the recorded diff of a deleted worktree, with the reason", () =>
	withScreen(async screen => {
		const { term, app, changes, shows } = screen;
		changes.arrive({ ...alpha, state: "unavailable", reason: "This worktree was deleted" });
		changes.end();
		await shows("Deleted folders (1)");
		for (const kind of ["bundle", "worktree"]) {
			moveTo(screen, kind);
			term.press("enter");
			await term.settle();
		}
		await shows("This worktree was deleted");
		term.press("]");
		await shows("session of src/cart.ts");
		term.press("s");
		expect(app.sidebar.selectedGroup()?.scope).toBe("session");
	}));

/** What the diff pane shows, left of the tree. */
const left = (term: ModeTerminal): string =>
	term
		.screen()
		.map(row => row.slice(0, 98))
		.join("\n");

it("clears the diff when the selected row lists no file, and says why", () =>
	withScreen(async ({ term, app, changes, shows }) => {
		const bulk = Array.from({ length: 60 }, (_, i) => file(`gen/item${i}.ts`, ["Main"], { batch: "run-1" }));
		const gone = group("old", [file("gone.ts", ["Writer"])], { state: "unavailable", reason: "It was deleted" });
		changes.answers.openRemote = async () => ({ ...remote, state: "unavailable", reason: "No answer from it" });
		changes.answers.files = async () => [];
		changes.arrive(alpha, group("bulky", bulk, { repo: "site" }), remote, gone);
		changes.end();
		await shows("session of src/cart.ts");
		const bundle = app.sidebar.rows().find(row => row.kind === "bundle" && row.label.startsWith("60 files"))!;
		const cases: [name: string, select: () => void, message: string][] = [
			["host", () => app.sidebar.pick("host:build-box", false), "No file selected"],
			["unfolded bulk change", () => app.sidebar.pick(bundle.key, false), "session of gen/item0.ts"],
			["folded bulk change", () => app.sidebar.pick(bundle.key, false), "No file selected"],
			["unopened folder", () => app.sidebar.selectGroup("gamma"), "No file selected"],
			["failed folder", () => app.sidebar.pick("open:gamma", true), "No answer from it"],
			["folded deleted folder", () => app.sidebar.selectGroup("old"), "It was deleted"],
			["deleted folder", () => app.sidebar.pick("group:old", false), "session of gone.ts"],
		];
		for (const [name, select, message] of cases) {
			app.sidebar.pick(app.sidebar.rows().find(row => row.key.endsWith("|src/cart.ts"))!.key, false);
			await term.waitFor(() => left(term).includes("session of src/cart.ts"));
			select();
			await term.waitFor(() => left(term).includes(message));
			expect([name, left(term).includes("cart.ts")]).toEqual([name, false]);
		}
		app.sidebar.selectGroup("alpha");
		await term.waitFor(() => left(term).includes("session of src/cart.ts"));
		app.sidebar.setScope("uncommitted");
		await term.waitFor(() => left(term).includes("No uncommitted changes"));
		app.sidebar.setScope("commits");
		await term.waitFor(() => left(term).includes("Open a commit to see its changes"));
	}));

it("says for each commit row without a file why there is none", () =>
	withScreen(async screen => {
		const { term, app, changes, shows } = screen;
		changes.answers.files = async (_id, scope) => (nameOf(scope).startsWith("1") ? [file("a.ts", [])] : []);
		changes.arrive(alpha);
		changes.end();
		await shows("cart.ts");
		app.sidebar.setScope("commits");
		await shows("Earlier work");
		moveTo(screen, "commit");
		term.press("enter");
		await term.waitFor(() => left(term).includes("1111111aaaa of a.ts"));
		term.press("down");
		term.press("down");
		await term.waitFor(() => left(term).includes("Open a commit to see its changes"));
		term.press("enter");
		await term.waitFor(() => left(term).includes("No file changes"));
	}));

it("says why the commits cannot be read after a refresh interrupted the open one", () =>
	withScreen(async screen => {
		const { term, app, changes, shows } = screen;
		changes.answers.files = () => Promise.withResolvers<ChangedFile[]>().promise;
		changes.arrive(alpha);
		changes.end();
		await shows("cart.ts");
		app.sidebar.setScope("commits");
		await shows("Add the cart");
		moveTo(screen, "commit");
		term.press("enter");
		await term.waitFor(() => left(term).includes("Loading…"));
		changes.answers.commits = async () => {
			throw new Error("repository is gone");
		};
		changes.arrive(alpha);
		term.press("r");
		await term.waitFor(() => left(term).includes("repository is gone"));
	}));

it("shows the repository's next file when the worker filter hides the shown one", () =>
	withScreen(async ({ term, app, changes, shows }) => {
		changes.arrive(alpha, beta);
		changes.end();
		await shows("session of src/cart.ts");
		term.press("home");
		expect(app.sidebar.selected()?.kind).toBe("repo");
		app.sidebar.toggleWorkers();
		app.sidebar.pick("worker:Tester", false);
		await term.waitFor(() => left(term).includes("session of src/price.ts"));
		expect(app.sidebar.selected()?.kind).toBe("repo");
	}));

it("folds a bulk change into one row that opens", () =>
	withScreen(async screen => {
		const bulk = Array.from({ length: 60 }, (_, i) => file(`gen/item${i}.ts`, ["Main"], { batch: "run-1" }));
		screen.changes.arrive(group("alpha", [...alpha.files, ...bulk]));
		screen.changes.end();
		await screen.shows("60 files from one command", "62 files");
		expect(screen.term.text()).not.toContain("item0.ts");
		moveTo(screen, "bundle");
		screen.term.press("enter");
		await screen.shows("item0.ts");
	}));

it("shows recorded pieces without line numbers, and says when content is missing", () =>
	withScreen(async ({ term, changes, shows }) => {
		changes.answers.diff = async (_id, _scope, path) =>
			path === "a.ts" ? "@@ -0,0 +0,0 @@\n-first old\n+first new\n@@ -0,0 +0,0 @@\n-second old\n+second new\n" : "";
		changes.arrive(
			group("alpha", [
				file("a.ts", ["Main"], { contentMissing: "unrecorded" }),
				file("b.bin", ["Main"], { contentMissing: "unrecorded" }),
			]),
		);
		changes.end();
		await shows("Recorded lines only", "first new", "second new");
		const row = term.screen().find(line => line.includes("first new"))!;
		expect(row.slice(0, row.indexOf("first old")).trim()).toBe("");
		term.press("]");
		await shows("The content of this change was not recorded");
	}));

it.each([
	["binary", "Binary file"],
	["too large", "too large to compare"],
	["not a file", "a link or another special file"],
] as const)("says why a file Git lists as %s has no diff", (contentMissing, reason) =>
	withScreen(async ({ app, changes, shows }) => {
		changes.answers.files = async () => [file("big.dat", [], { contentMissing, added: 0, removed: 0 })];
		changes.answers.diff = async () => "";
		changes.arrive(alpha);
		changes.end();
		await shows("cart.ts");
		app.sidebar.setScope("uncommitted");
		await shows("big.dat", reason);
	}),
);

it("reloads the shown diff on refresh, also when its line counts stay the same", () =>
	withScreen(async ({ term, app, changes, shows }) => {
		let now = "two";
		changes.answers.diff = async (_id, scope) => patch(`${nameOf(scope)} ${now}`);
		changes.answers.files = async () => [file("src/cart.ts", [], { added: now === "four" ? 44 : 2 })];
		const refresh = async (next: string): Promise<void> => {
			now = next;
			changes.arrive(alpha);
			term.press("r");
			await shows(next);
		};
		changes.arrive(alpha);
		changes.end();
		await shows("session two");
		await refresh("session three");
		app.sidebar.setScope("uncommitted");
		await shows("uncommitted session three");
		// The repository's row shows the same file.
		term.press("home");
		await refresh("four");
		await shows("+44");
		// The list of workers is open: the diff beside it is still the file's.
		term.press("f");
		await shows("Show changes by");
		await refresh("five");
	}));

describe("a refresh", () => {
	const opened: ChangeGroup = { ...remote, state: "ready" };
	const names = ["f1.ts", "f2.ts", "f3.ts"];

	/** The folder on the host, opened and compared with its last commit. */
	const openFolder = async (screen: Screen): Promise<void> => {
		const { app, changes, term, shows } = screen;
		changes.answers.openRemote = async () => opened;
		changes.answers.files = async () => names.map(name => file(name, []));
		changes.arrive(remote);
		changes.end();
		await shows("build-box");
		app.sidebar.selectGroup("gamma");
		moveTo(screen, "open");
		term.press("enter");
		await shows("Latest commits");
		app.sidebar.setScope("uncommitted");
		await shows("f3.ts");
	};

	it("finishes when it is asked for twice, however long the host takes", () =>
		withScreen(async screen => {
			const { app, changes, term } = screen;
			await openFolder(screen);
			const answers: PromiseWithResolvers<ChangeGroup>[] = [];
			changes.answers.openRemote = () => {
				const answer = Promise.withResolvers<ChangeGroup>();
				answers.push(answer);
				return answer.promise;
			};
			changes.arrive(remote, remote);
			term.press("r");
			term.press("r");
			await term.waitFor(() => answers.length > 0);
			for (let i = 0; i < answers.length; i++) {
				answers[i]!.resolve(opened);
				await Bun.sleep(5);
			}
			await term.waitFor(() => app.store.entries.peek().get("gamma")!.files?.value !== undefined);
			expect(app.store.entries.peek().get("gamma")).toMatchObject({
				scope: "uncommitted",
				group: { state: "ready" },
			});
			expect(app.store.entries.peek().get("gamma")!.opening?.busy).toBeFalsy();
		}));

	it("reads the other local worktrees again too, but asks no host for another folder", () =>
		withScreen(async screen => {
			const { app, changes, term, shows } = screen;
			let state = "before";
			changes.answers.commits = async () => [commit("1111111aaaa", `Work ${state}`)];
			const third = group("third", [file("c.ts", ["Main"])], { repo: "tools" });
			changes.arrive(alpha, beta, third);
			await openFolder(screen);
			changes.answers.files = async (id, scope) => [file(`${id}-${nameOf(scope)}-${state}.ts`, [])];
			app.sidebar.selectGroup("third");
			app.sidebar.setScope("commits");
			await shows("Work before");
			app.sidebar.pick("commit:third:1111111aaaa", true);
			await shows("third-1111111aaaa-before.ts");
			for (const id of ["beta", "alpha"]) {
				app.sidebar.selectGroup(id);
				app.sidebar.setScope("uncommitted");
				await shows(`uncommitted of ${id}-uncommitted-before.ts`);
			}
			// The repository's row stands for the worktree of the file it shows.
			term.press("home");
			expect(app.sidebar.selected()?.kind).toBe("repo");

			state = "after";
			const slow = Promise.withResolvers<void>();
			const { files } = changes.answers;
			changes.answers.files = async (id, scope, signal) => {
				if (id === "alpha") await slow.promise;
				return files!(id, scope, signal);
			};
			changes.asked.length = 0;
			changes.arrive(alpha, beta, third, remote);
			term.press("r");
			await shows("beta-uncommitted-after.ts", "Work after", "third-1111111aaaa-after.ts");
			slow.resolve();
			await shows("uncommitted of alpha-uncommitted-after.ts");
			expect(term.text()).not.toContain("before");
			expect(changes.asked.filter(ask => ask.includes("gamma"))).toEqual([]);

			app.sidebar.selectGroup("beta");
			await shows("uncommitted of beta-uncommitted-after.ts");
		}));

	it.each(["uncommitted", "branch", "commits"] as const)(
		"keeps the selected file of %s selected, visible and usable while Git runs",
		scope =>
			withScreen(async ({ term, app, changes, shows }) => {
				const many = Array.from({ length: 80 }, (_, i) => file(`n${i + 10}.txt`, []));
				changes.answers.files = async () => many;
				changes.arrive(alpha, beta);
				changes.end();
				await shows("cart.ts");
				app.sidebar.selectGroup("alpha");
				app.sidebar.setScope(scope);
				if (scope === "commits") {
					await shows("Add the cart");
					app.sidebar.selectGroup("alpha");
					term.press("down");
					term.press("enter");
				}
				await shows("n10.txt");
				const selected = () => {
					const row = app.sidebar.selected();
					return row?.kind === "entry" && row.entry.kind === "file" ? row.entry.file.source : row?.kind;
				};
				const listed = (name: string) => term.screen().some(row => row.slice(98).includes(name));
				for (let i = 0; i < 100 && selected() !== "n60.txt"; i++) term.press("down");
				await term.waitFor(() => listed("n60.txt"));

				const answer = Promise.withResolvers<ChangedFile[]>();
				changes.answers.files = () => answer.promise;
				changes.asked.length = 0;
				changes.arrive(alpha, beta);
				term.press("r");
				await term.waitFor(() => changes.asked.some(ask => ask.startsWith("files alpha")));
				await setImmediate();
				expect(selected()).toBe("n60.txt");
				expect(listed("n60.txt")).toBe(true);
				term.press("down");
				expect(selected()).toBe("n61.txt");
				await term.waitFor(() => listed("n61.txt"));

				answer.resolve([file("n05.txt", []), ...many]);
				await term.waitFor(
					() => app.store.entries.peek().get("alpha")?.[scope === "commits" ? "commit" : "files"]?.busy === false,
				);
				await setImmediate();
				expect(selected()).toBe("n61.txt");
				await term.waitFor(() => listed("n61.txt"));
			}),
	);

	it.each([
		["opened", "2222222bbbb", "2222222bbbb"],
		["closed", "1111111aaaa", undefined],
	])("shows the new list of commits when a commit is %s before it is there", (_, picked, open) =>
		withScreen(async ({ term, app, changes, shows }) => {
			changes.arrive(alpha);
			changes.end();
			await shows("cart.ts");
			app.sidebar.selectGroup("alpha");
			app.sidebar.setScope("commits");
			await shows("Add the cart");
			app.sidebar.pick("commit:alpha:1111111aaaa", true);
			await shows("1111111aaaa of 1111111aaaa.ts");

			const answers: PromiseWithResolvers<SessionCommit[]>[] = [];
			changes.answers.commits = () => {
				const answer = Promise.withResolvers<SessionCommit[]>();
				answers.push(answer);
				return answer.promise;
			};
			const refresh = async (): Promise<void> => {
				const asked = answers.length;
				changes.arrive(alpha);
				term.press("r");
				await term.waitFor(() => answers.length > asked);
			};
			const settled = () =>
				term.waitFor(
					screen =>
						!isLoading(app.store.entries.peek().get("alpha")!) && !screen.some(row => row.includes("Loading")),
				);

			await refresh();
			app.sidebar.pick(`commit:alpha:${picked}`, true);
			answers[0]!.resolve([
				commit("3333333cccc", "Newest work"),
				commit("1111111aaaa", "Add the cart"),
				commit("2222222bbbb", "Earlier work"),
			]);
			await shows("Newest work");
			await settled();
			expect(app.store.entries.peek().get("alpha")!.commit?.id).toBe(open);
			if (open) await shows(`${open} of ${open}.ts`);

			// Nor does a list that cannot be read leave the commit loading.
			await refresh();
			app.sidebar.pick("commit:alpha:3333333cccc", true);
			answers[1]!.reject(new Error("no list"));
			await shows("no list");
			await settled();
		}),
	);

	it("shows nothing of the old scope while another one loads", () =>
		withScreen(async ({ app, changes, shows, term }) => {
			changes.arrive(alpha);
			changes.end();
			await shows("cart.ts");
			app.sidebar.selectGroup("alpha");
			app.sidebar.setScope("uncommitted");
			await shows("uncommitted.ts");
			changes.answers.files = () => Promise.withResolvers<ChangedFile[]>().promise;
			app.sidebar.setScope("branch");
			await shows("Loading files…");
			expect(term.text()).not.toContain("uncommitted.ts");
		}));

	it("shows a worktree picked while the host of the refreshed folder does not answer", () =>
		withScreen(async screen => {
			const { app, changes, term, shows } = screen;
			changes.arrive(alpha);
			await openFolder(screen);
			app.sidebar.selectGroup("alpha");
			app.sidebar.setScope("uncommitted");
			await shows("uncommitted of f1.ts");
			app.sidebar.selectGroup("gamma");

			changes.answers.openRemote = () => Promise.withResolvers<ChangeGroup>().promise;
			const answer = Promise.withResolvers<ChangedFile[]>();
			changes.answers.files = () => answer.promise;
			changes.arrive(alpha, remote);
			term.press("r");
			await shows("Connecting to build-box");
			app.sidebar.selectGroup("alpha");
			await term.waitFor(() => left(term).includes("uncommitted of f1.ts"));
			await shows("Loading files…");
			answer.resolve([file("now.ts", [])]);
			await term.waitFor(() => left(term).includes("uncommitted of now.ts"));
		}));

	it("keeps the scope picked while it reads the session", () =>
		withScreen(async ({ app, changes, term, shows }) => {
			changes.arrive(alpha);
			await shows("session of src/cart.ts");
			term.press("r");
			app.sidebar.setScope("uncommitted");
			await shows("uncommitted of uncommitted.ts");
			changes.arrive(alpha);
			changes.end();
			await term.waitFor(() => !app.store.reading.peek());
			await Bun.sleep(5);
			expect(app.store.entries.peek().get("alpha")!.scope).toBe("uncommitted");
			await shows("uncommitted of uncommitted.ts");
		}));

	it("keeps the selected file of a folder on a host, unless another row is picked meanwhile", () =>
		withScreen(async screen => {
			const { app, changes, term, shows } = screen;
			await openFolder(screen);
			app.sidebar.selectGroup("gamma");
			for (let i = 0; i < 3; i++) term.press("down");
			await shows("uncommitted of f3.ts");
			const key = selectedKey(app);
			changes.arrive(remote);
			term.press("r");
			await term.waitFor(() => changes.asked.filter(item => item === "open gamma").length === 2);
			await term.waitFor(() => selectedKey(app) === key);
			await shows("uncommitted of f3.ts");

			const answer = Promise.withResolvers<ChangeGroup>();
			changes.answers.openRemote = () => answer.promise;
			changes.arrive(remote);
			term.press("r");
			await shows("Connecting to build-box");
			app.sidebar.selectGroup("gamma");
			const picked = selectedKey(app);
			answer.resolve(opened);
			await shows("f3.ts");
			expect(selectedKey(app)).toBe(picked);
		}));

	it("keeps the open commit of a folder on a host", () =>
		withScreen(async screen => {
			const { app, changes, term, shows } = screen;
			await openFolder(screen);
			app.sidebar.setScope("commits");
			await shows("Add the cart");
			moveTo(screen, "commit");
			term.press("enter");
			await shows("f3.ts");
			const { id } = app.store.entries.peek().get("gamma")!.commit!;
			changes.arrive(remote);
			term.press("r");
			await term.waitFor(() => changes.asked.filter(item => item === `files gamma ${id}`).length === 2);
			await shows("f3.ts");
			expect(app.store.entries.peek().get("gamma")).toMatchObject({ scope: "commits", commit: { id, busy: false } });
		}));
});

it("strips control sequences from what a host or a repository names", () =>
	withScreen(async ({ term, app, changes, shows }) => {
		const evil = "\x1b]52;c;ZXZpbA==\x07\x1b[31m";
		const reason = `refused ${evil}by host`;
		changes.answers.openRemote = async () => ({ ...remote, state: "unavailable", reason });
		changes.answers.files = async () => [file(`di${evil}r/na${evil}me.ts`, [])];
		changes.answers.diff = async (_id, _scope, path) => {
			throw new Error(`no ${path}`);
		};
		changes.arrive(group("alpha", alpha.files, { repo: `sh${evil}op` }), remote);
		changes.end();
		await shows("shop", "no src/cart.ts");
		app.sidebar.setScope("uncommitted");
		await shows("dir", "name.ts", "no dir/name.ts");
		app.sidebar.selectGroup("gamma");
		app.sidebar.pick("open:gamma", true);
		await term.waitFor(() => left(term).includes("refused by host"));
		const written = term.memory.output.join("");
		expect(written).not.toContain("]52;");
		expect(written).not.toContain(evil);
	}));

it("cancels everything that still runs when it closes", () =>
	withScreen(async ({ term, app, changes, closed, shows }) => {
		changes.answers.diff = () => Promise.withResolvers<string>().promise;
		changes.answers.files = () => Promise.withResolvers<ChangedFile[]>().promise;
		changes.arrive(alpha);
		await shows("cart.ts");
		app.sidebar.setScope("branch");
		await shows("Loading files…");
		changes.arrive(beta);
		await shows("intro.md");
		term.press("q");
		await closed;
		expect(changes.signals.length).toBeGreaterThan(2);
		expect(changes.signals.every(signal => signal.aborted)).toBe(true);
	}));

it("fits 80 columns: tree, scopes and diff side by side, long reasons wrapped", () =>
	withScreen(async ({ term, app, changes, shows }) => {
		const reason = "The host could not be reached in time, and nothing is known about when it will answer again";
		changes.arrive(alpha, { ...remote, state: "unavailable", reason });
		changes.end();
		await shows("cart.ts", "Session", "Uncommitted", "Branch", "Commits", "price.ts", "session of");
		app.sidebar.selectGroup("gamma");
		await shows("reached in time");
		const pane = term.screen().map(row => row.slice(0, 49).trim());
		expect(pane.join(" ")).toContain(reason);
		const side = term.screen().map(row => row.slice(50).trim());
		expect(side.join(" ")).toContain(reason);
		expect(Math.max(...term.screen().map(row => Bun.stringWidth(row)))).toBeLessThanOrEqual(80);
	}, 80));

it("names the root folder in Tern when files outside a repository share only that", async () => {
	ensureTheme();
	await using ui = await nativeShell();
	const changes = new FakeChanges();
	const closed = presentSessionChanges(ui.shell, changes);
	const files = [file("/srv/notes/plan.txt", ["Main"]), file("/etc/app/x.conf", ["Main"])];
	changes.arrive(group("loose", files, { repo: undefined, worktree: undefined }));
	changes.end();
	for (let i = 0; i < 12; i++) await setImmediate();
	const lists = ui.children(ui.node("col", "changes")).filter(node => node.k === "list");
	const labels = lists.flatMap(list => ui.children(list)).map(item => (item.p.label as { t: string }[])[0]!.t);
	expect(labels).toEqual(["Outside a repository", "/", "etc/app", "x.conf", "srv/notes", "plan.txt"]);
	ui.click("button", "close");
	await closed;
});

it("gives Tern a selectable tree with worker and scope controls", async () => {
	ensureTheme();
	await using ui = await nativeShell();
	const changes = new FakeChanges();
	const closed = presentSessionChanges(ui.shell, changes);
	const turn = async (): Promise<void> => {
		for (let i = 0; i < 12; i++) await setImmediate();
	};
	changes.arrive(alpha, remote);
	changes.end();
	await turn();
	const lists = () => ui.children(ui.node("col", "changes")).filter(node => node.k === "list");
	const items = () => lists().flatMap(list => ui.children(list));
	const label = (item: { p: Record<string, unknown> }): string =>
		(item.p.label as { t: string }[]).map(span => span.t).join("");
	expect(items().map(label)).toEqual(["shop", "alpha main", "src", "cart.ts", "price.ts", "build-box"]);
	const pickRow = async (name: string): Promise<void> => {
		const row = items().find(item => label(item).startsWith(name))!;
		ui.send({ ev: "select", sf: ui.sf, id: row.parent!, item: row.id.slice(row.id.lastIndexOf("/") + 1) });
		await turn();
	};
	for (const name of ["build-box", "Other folders", "gamma"]) await pickRow(name);
	expect(items().map(label).slice(-3)).toEqual([
		"Other folders used over SSH (1)",
		"gamma /work",
		"Open on build-box",
	]);
	// The note wraps: a list row would cut it off.
	const notes = ui.children(ui.node("col", "changes")).filter(node => node.k === "row");
	expect(JSON.stringify(notes.map(note => ui.tree(note.id)))).toContain("are not recorded line by line.");
	expect(notes.flatMap(note => ui.children(note)).find(node => node.k === "text")?.p.wrap).toBe("word");
	expect(() => ui.node("diff")).toThrow();

	await pickRow("cart.ts");
	expect(ui.node("diff").p.text).toContain("+session of src/cart.ts");
	await pickRow("price.ts");
	expect(ui.node("diff").p.text).toContain("+session of src/price.ts");
	expect(ui.node("tabs", "scope").p.active).toBe("session");

	ui.click("button", "workers");
	await turn();
	expect(items().map(label)).toEqual(["All workers", "Main", "Tester"]);
	ui.type("\x1b");
	await Bun.sleep(100);
	expect(items().map(label)).toContain("cart.ts");
	ui.click("button", "close");
	await closed;
	expect(ui.shell.overlays.open()).toBe(false);
});

it.each([
	["added", 0, 700_000],
	["modified", 1, 1],
	["rewritten", 700_000, 700_000],
])("shows a file of 700,000 lines that was %s", (_, removed, added) =>
	withScreen(async ({ term, app, changes, shows }) => {
		const count = 700_000;
		const kept = count - added;
		const long =
			`--- a/x\n+++ b/x\n@@ -1,${kept + removed} +1,${count} @@\n` +
			"-old\n".repeat(removed) +
			"+new\n".repeat(added) +
			" 1\n".repeat(kept);
		changes.answers.diff = async (_id, _scope, path) => (path.endsWith("cart.ts") ? patch("small") : long);
		changes.arrive(alpha);
		changes.end();
		await shows("small");
		term.press("]");
		await term.waitFor(() => app.pane.doc?.rows.length === count);
		expect([app.pane.doc!.additions, app.pane.doc!.deletions]).toEqual([added, removed]);
	}),
);

it("shows the hunks Git found, with the lines around them", () => {
	const kept = (count: number) => " same\n".repeat(count);
	const at = (diff: string) =>
		diffSides(`@@ -1 +1 @@\n${diff}`).streamResult.hunks.map(hunk => [
			`${hunk.oldStart},${hunk.oldLines} ${hunk.newStart},${hunk.newLines}`,
			hunk.lines.length,
		]);
	expect(at(`-a\n+b\n${kept(6)}+c\n${kept(9)}-d\n`)).toEqual([
		["1,10 1,11", 12],
		["14,4 15,3", 4],
	]);
	expect(at("+a\n+b\n\\ No newline at end of file\n")).toEqual([["0,0 1,2", 3]]);
	expect(at("-a\n")).toEqual([["1,1 0,0", 1]]);
	expect(at(`+a\n${kept(5)}\\ No newline at end of file\n`)).toEqual([["1,3 1,4", 4]]);
	expect(at(kept(3))).toEqual([]);
});

it.each([
	["only has a message", "binary"],
	["is still loading", undefined],
] as const)("opens a picked file at its start after alt+up led to one that %s", (_, contentMissing) =>
	withScreen(async ({ term, app, changes, shows }) => {
		const same = " same\n".repeat(60);
		const far = `--- a/x\n+++ b/x\n@@ -1,122 +1,122 @@\n-old\n+first\n${same}-old\n+second\n${same}`;
		changes.answers.diff = (_id, _scope, path) =>
			path === "b"
				? contentMissing
					? Promise.resolve("")
					: Promise.withResolvers<string>().promise
				: Promise.resolve(far);
		changes.arrive(group("alpha", [file("a", []), file("b", [], { contentMissing }), file("c", [])]));
		changes.end();
		const pick = async (key: string, path: string): Promise<void> => {
			for (let i = 0; i < 10 && app.currentFile.peek()?.path !== path; i++) term.press(key);
			expect(app.currentFile.peek()?.path).toBe(path);
			if (path !== "b") await term.waitFor(() => app.pane.doc?.filePath === path);
		};
		await shows("first");
		const start = app.pane.cursor;
		await pick("down", "c");
		term.press("alt+up");
		expect(app.currentFile.peek()?.path).toBe("b");
		if (contentMissing) await shows("Binary file");
		await pick("up", "a");
		expect(app.pane.cursor).toBe(start);
	}),
);

it("says in the pane why a diff cannot be shown", () =>
	withScreen(async ({ app, changes, shows }) => {
		changes.arrive(alpha);
		changes.end();
		await shows("session of src/cart.ts");
		app.loadContents = async () => ({
			kind: "text",
			newText: "",
			get oldText(): string {
				throw new Error("this file cannot be aligned");
			},
		});
		app.showFile(app.currentFile.peek());
		await shows("this file cannot be aligned");
		expect(app.pane.emptyMessage).toBe("this file cannot be aligned");
	}));
