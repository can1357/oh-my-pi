/** The status line's branch (`status.git`) opens `/git`, and unlike the typed command can be clicked at any time. */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as changedWorktrees from "@oh-my-pi/pi-coding-agent/commit/selective/changed-worktrees";
import { CommitWatch } from "@oh-my-pi/pi-coding-agent/commit/selective/commit-records";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import * as piUtils from "@oh-my-pi/pi-utils";
import type { TspEvent, TspNode } from "@oh-my-pi/pi-wire";
import * as gitTui from "../../src/cli/git-tui";
import * as hookSelector from "../../src/ui/overlays/pickers/hook-selector";
import { type NativeNode, nativeShell } from "../helpers/native-shell";
import { useModeHarness } from "../helpers/tcodingagen19";
import { cleanupTempDirs, commitFiles, git as runGit, initRepo, tempDir } from "../helpers/tcodingagen38";

interface NativeUi extends AsyncDisposable {
	readonly sf: string;
	node(kind: string, key?: string): NativeNode;
	tree(id: string): TspNode;
	children(node: NativeNode): NativeNode[];
	send(event: TspEvent): void;
	type(text: string): void;
}

const h = useModeHarness();
let ui: NativeUi;
let current: string;

beforeEach(async () => {
	const other = await tempDir();
	// Reads as bold where markdown is parsed.
	current = path.join(await tempDir(), "__proj__");
	await fs.mkdir(current);
	for (const repo of [current, other]) {
		await initRepo(repo);
		await commitFiles(repo, { "a.ts": "a\n" });
	}
	vi.spyOn(piUtils, "getProjectDir").mockReturnValue(current);
	ChangeJournal.at(h.session.sessionManager.getArtifactsDir()!).recordChange({
		agent: "Main",
		tool: "write",
		path: path.join(other, "a.ts"),
		before: null,
		after: "a\n",
	});
	ui = await nativeShell(h.mode.shell);
});

afterEach(async () => {
	await ui[Symbol.asyncDispose]();
	HistoryStorage.close();
	await cleanupTempDirs();
});

const click = () => {
	const composer = ui.children(ui.node("col", "composer")).find(node => node.p.role === "omp.editor");
	if (!composer) throw new Error("No composer in the native document");
	ui.send({ ev: "action", sf: ui.sf, id: composer.id, act: "status.git" });
};
const pickerOpen = (open: boolean) => vi.waitFor(() => expect(h.mode.editorAreaDialogOpen()).toBe(open));

it("opens one picker over a draft while omp works, and Escape gives the draft the keys back", async () => {
	const select = vi.spyOn(hookSelector, "HookSelector");
	const git = vi.spyOn(gitTui, "showGitOverlay").mockResolvedValue(undefined);
	const prompt = vi.spyOn(h.session, "prompt");
	const abort = vi.spyOn(h.session, "abort");
	Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => true });
	h.mode.composer.setText("half a thought");

	click();
	click();
	await pickerOpen(true);
	click();
	ui.type("\x1b[27u");
	await pickerOpen(false);

	expect(select).toHaveBeenCalledTimes(1);
	expect(git).not.toHaveBeenCalled();
	expect(h.mode.composer.text()).toBe("half a thought");
	expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
	expect(prompt).not.toHaveBeenCalled();
	expect(abort).not.toHaveBeenCalled();
});

it("opens the current repository on Enter, once until the view closes", async () => {
	const closed = Promise.withResolvers<void>();
	const git = vi.spyOn(gitTui, "showGitOverlay").mockReturnValue(closed.promise);
	const select = vi.spyOn(hookSelector, "HookSelector");
	click();
	await pickerOpen(true);
	ui.type("\r");
	await vi.waitFor(() => expect(git).toHaveBeenCalledTimes(1));
	click();
	closed.resolve();
	await vi.waitFor(() => {
		click();
		expect(select).toHaveBeenCalledTimes(2);
	});
	expect(git).toHaveBeenCalledTimes(1);
	expect(path.basename(git.mock.calls[0]![1]!.cwd!)).toBe(path.basename(current));
});

it("opens a revision in the current repository without asking", async () => {
	const git = vi.spyOn(gitTui, "showGitOverlay").mockResolvedValue(undefined);
	const select = vi.spyOn(hookSelector, "HookSelector");
	h.mode.showGitUi("HEAD~1");
	await vi.waitFor(() => expect(git).toHaveBeenCalledTimes(1));
	expect(git.mock.calls[0]![1]).toMatchObject({ cwd: current, revision: "HEAD~1" });
	expect(select).not.toHaveBeenCalled();
});

const refused = () => {
	const status = vi.spyOn(h.mode, "showStatus");
	click();
	return vi.waitFor(() => expect(status).toHaveBeenCalledTimes(1));
};

it("leaves an open selector as it is", async () => {
	const answer = h.mode.showHookSelector("Pick", ["one", "two"]);
	await refused();
	ui.type("\r");
	expect(await answer).toBe("one");
	expect(h.mode.editorAreaDialogOpen()).toBe(false);
});

it("leaves a picker outside the dialog queue as it is", async () => {
	h.mode.showThinkingSelector();
	const focused = h.mode.shell.focused();
	await refused();
	expect(h.mode.shell.focused()).toBe(focused);
	expect(h.mode.editorAreaDialogOpen()).toBe(true);
});

it("leaves an agent's question waiting", async () => {
	const controller = new ExtensionUiController(h.mode);
	const answered = vi.fn();
	const answer = controller
		.showAskDialog([{ id: "confirm", question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }])
		.then(answered);
	await refused();
	expect(answered).not.toHaveBeenCalled();
	expect(controller.composerAsk()).toBe("pending");
	controller.cancelAsk();
	await answer;
	expect(h.mode.editorAreaDialogOpen()).toBe(false);
});

it("gives way to a question, and works again afterwards", async () => {
	click();
	await pickerOpen(true);
	const answer = h.mode.showHookSelector("Pick", ["one", "two"]);
	ui.type("\r");
	expect(await answer).toBe("one");
	await vi.waitFor(() => {
		click();
		expect(h.mode.editorAreaDialogOpen()).toBe(true);
	});
});

it("does not hold back later questions when another menu replaces it", async () => {
	click();
	await pickerOpen(true);
	h.mode.showThinkingSelector();
	ui.type("\x1b[27u");
	await pickerOpen(false);
	const answer = h.mode.showHookSelector("Pick", ["one", "two"]);
	await pickerOpen(true);
	ui.type("\r");
	expect(await answer).toBe("one");
});

/** Pick the current repository, and wait for the list of what to open in it. */
async function pickCurrent() {
	const select = vi.spyOn(hookSelector, "HookSelector");
	click();
	await pickerOpen(true);
	ui.type("\r");
	await vi.waitFor(() => expect(select).toHaveBeenCalledTimes(2));
	await pickerOpen(true);
	return select;
}

/** Have the session commit twice in the current repository, and open the list of its commits. */
async function openCommits(): Promise<void> {
	for (const text of ["one\n", "two\n"]) {
		ChangeJournal.at(h.session.sessionManager.getArtifactsDir()!).recordChange({
			agent: "Main",
			tool: "write",
			path: path.join(current, "a.ts"),
			before: null,
			after: text,
		});
		await commitFiles(current, { "a.ts": text }, text);
	}
	const select = await pickCurrent();
	click();
	expect(select).toHaveBeenCalledTimes(2);
}

it("offers a recorded commit of a file nobody journaled, and not a pulled one of a session file", async () => {
	// Git dates have whole seconds: the first commit must not seem to follow the session's write.
	await runGit(current, ["commit", "-q", "--amend", "--no-edit", "--date", "2020-01-01T00:00:00Z"]);
	const journal = ChangeJournal.at(h.session.sessionManager.getArtifactsDir()!);
	const watch = CommitWatch.at(journal);
	const file = path.join(current, "a.ts");
	await Bun.write(file, "mine\n");
	journal.recordChange({ agent: "Main", tool: "write", path: file, before: "a\n", after: "mine\n" });
	watch.wrote(file);
	const end = watch.run({ agent: "Main" }, current);
	await Bun.write(path.join(current, "VERSION"), "2\n");
	await runGit(current, ["add", "VERSION"]);
	await runGit(current, ["commit", "-qm", "release"]);
	end();
	await runGit(current, ["commit", "-qam", "pulled", "--author", "Else <else@example.com>"]);
	await Bun.write(file, "uncommitted\n");

	const select = await pickCurrent();
	expect(select.mock.calls[1]![0].options).toEqual([
		{ label: "Uncommitted changes" },
		expect.objectContaining({ label: expect.stringMatching(/^[0-9a-f]+ release$/) }),
	]);
});

it("names the picked worktree's folder as it is above its commits", async () => {
	await openCommits();
	expect(JSON.stringify(ui.tree(ui.node("col", "head").id))).toContain("__proj__");
});

it("does not hold back /git or later questions when another menu replaces the commits", async () => {
	const git = vi.spyOn(gitTui, "showGitOverlay").mockResolvedValue(undefined);
	await openCommits();
	h.mode.showThinkingSelector();
	ui.type("\x1b[27u");
	await pickerOpen(false);
	const answer = h.mode.showHookSelector("Pick", ["one", "two"]);
	await pickerOpen(true);
	ui.type("\r");
	expect(await answer).toBe("one");
	expect(git).not.toHaveBeenCalled();
	await vi.waitFor(() => {
		click();
		expect(h.mode.editorAreaDialogOpen()).toBe(true);
	});
});

it.each([
	["two commits", ["one", "two"]],
	["one commit", ["one"]],
	["no commits", []],
	["a failed lookup", undefined],
] as const)("leaves a dialog opened while the commits are read as it is, with %s", async (_, shas) => {
	const git = vi.spyOn(gitTui, "showGitOverlay").mockResolvedValue(undefined);
	const reading = Promise.withResolvers<void>();
	const read = vi.spyOn(changedWorktrees, "sessionCommits").mockImplementation(async () => {
		await reading.promise;
		if (!shas) throw new Error("unreadable");
		const commit = { shortSha: "", authorName: "", date: new Date().toISOString() };
		return shas.map(sha => ({ ...commit, sha, subject: sha }));
	});
	const status = vi.spyOn(h.mode, "showStatus");
	click();
	await pickerOpen(true);
	ui.type("\r");
	await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
	const answer = h.mode.showHookSelector("Pick", ["one", "two"]);
	await pickerOpen(true);
	reading.resolve();
	await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(1));
	ui.type("\r");
	expect(await answer).toBe("one");
	expect(git).not.toHaveBeenCalled();
});

const withoutPicker = [
	["the lookup fails", undefined, false],
	["no other worktree was changed", 0, false],
	["the only changed worktree opens from outside a repository", 1, true],
] as const;

/** Holds the worktree lookup until `reading` resolves; it then finds `count` worktrees, or fails without one. */
async function holdLookup(count: number | undefined, outside: boolean) {
	const repo = current;
	if (outside) vi.spyOn(piUtils, "getProjectDir").mockReturnValue(await tempDir());
	const git = vi.spyOn(gitTui, "showGitOverlay").mockResolvedValue(undefined);
	const reading = Promise.withResolvers<void>();
	const read = vi.spyOn(changedWorktrees, "changedWorktrees").mockImplementation(async () => {
		await reading.promise;
		if (count === undefined) throw new Error("unreadable");
		const worktree = { root: repo, head: "main", agents: ["Main"], files: 1 };
		return { worktrees: Array(count).fill(worktree), outside: 0 };
	});
	return { git, read, reading, status: vi.spyOn(h.mode, "showStatus") };
}

it.each(withoutPicker)("opens over a question that already waits when %s", async (_, count, outside) => {
	const { git, reading, status } = await holdLookup(count, outside);
	const controller = new ExtensionUiController(h.mode);
	const answered = vi.fn();
	const answer = controller
		.showAskDialog([{ id: "confirm", question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }])
		.then(answered);
	expect(controller.composerAsk()).toBe("pending");
	click();
	reading.resolve();
	await vi.waitFor(() => expect(git).toHaveBeenCalledTimes(1));
	expect(status).not.toHaveBeenCalled();
	expect(answered).not.toHaveBeenCalled();
	expect(controller.composerAsk()).toBe("pending");
	controller.cancelAsk();
	await answer;
});

it("leaves the next dialog as it is when the waiting one is answered during the worktree lookup", async () => {
	const { git, read, reading, status } = await holdLookup(0, false);
	const first = h.mode.showHookSelector("First", ["one", "two"]);
	const second = h.mode.showHookSelector("Second", ["three", "four"]);
	click();
	await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
	ui.type("\r");
	expect(await first).toBe("one");
	reading.resolve();
	await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(1));
	ui.type("\r");
	expect(await second).toBe("three");
	expect(git).not.toHaveBeenCalled();
});

it.each(withoutPicker)(
	"leaves a dialog opened during the worktree lookup as it is when %s",
	async (_, count, outside) => {
		const { git, read, reading, status } = await holdLookup(count, outside);
		click();
		await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
		const answer = h.mode.showHookSelector("Pick", ["one", "two"]);
		await pickerOpen(true);
		reading.resolve();
		await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(1));
		ui.type("\r");
		expect(await answer).toBe("one");
		expect(git).not.toHaveBeenCalled();
	},
);

/** Puts a question up beside the open picker, then picks the picker's first row with the keyboard back in it. */
async function pickBesideQuestion() {
	const picker = h.mode.shell.focused();
	const controller = new ExtensionUiController(h.mode);
	const answered = vi.fn();
	const answer = controller
		.showAskDialog([{ id: "confirm", question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }])
		.then(answered);
	expect(controller.composerAsk()).toBe("pending");
	h.mode.shell.focus(picker);
	ui.type("\r");
	return {
		answered,
		async cancel() {
			controller.cancelAsk();
			await answer;
		},
	};
}

it.each([
	["one commit", ["one"]],
	["no commits", []],
	["a failed lookup", undefined],
] as const)("opens over a question that already waits when the commits are read, with %s", async (_, shas) => {
	const git = vi.spyOn(gitTui, "showGitOverlay").mockResolvedValue(undefined);
	vi.spyOn(changedWorktrees, "sessionCommits").mockImplementation(async () => {
		if (!shas) throw new Error("unreadable");
		const commit = { shortSha: "", authorName: "", date: new Date().toISOString() };
		return shas.map(sha => ({ ...commit, sha, subject: sha }));
	});
	const status = vi.spyOn(h.mode, "showStatus");
	click();
	await pickerOpen(true);
	const question = await pickBesideQuestion();
	await vi.waitFor(() => expect(git).toHaveBeenCalledTimes(1));
	expect(status).not.toHaveBeenCalled();
	expect(question.answered).not.toHaveBeenCalled();
	await question.cancel();
});

it("opens the picked commit over a question that came up beside the list", async () => {
	const git = vi.spyOn(gitTui, "showGitOverlay").mockResolvedValue(undefined);
	await openCommits();
	const status = vi.spyOn(h.mode, "showStatus");
	const question = await pickBesideQuestion();
	await vi.waitFor(() => expect(git).toHaveBeenCalledTimes(1));
	expect(status).not.toHaveBeenCalled();
	expect(question.answered).not.toHaveBeenCalled();
	await question.cancel();
});
