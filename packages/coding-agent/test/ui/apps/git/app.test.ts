import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { GitTuiHost } from "../../../../src/cli/git-tui/model/git-tui";
import type {
	AssetFileContents,
	ChangedFile,
	FileContents,
	FileStreamUpdate,
	GitTuiModel,
	GitViewState,
} from "../../../../src/cli/git-tui/model/state";
import { GitAppModel } from "../../../../src/ui/apps/git";
import { unifiedText } from "../../../../src/ui/apps/git/diff-pane";
import { DiffPaneModel } from "../../../../src/ui/apps/git/diff-pane-model";
import { buildDiffDocument } from "../../../../src/ui/apps/git/document";
import { presentGitApp } from "../../../../src/cli/git-tui";
import { setKeyHintPlatform } from "@oh-my-pi/pi-tui/theme/keys";
import { ensureTheme } from "../../../../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "../../../helpers/mode-terminal";
import { nativeShell } from "../../../helpers/native-shell";

process.env.TZ = "UTC";

// Key hints draw macOS modifier glyphs (`⌥↑`) here on every host; Linux spells them out (`Alt+↑`).
beforeAll(() => setKeyHintPlatform("darwin"));
afterAll(() => setKeyHintPlatform(undefined));

interface AppInputs {
	readonly model: GitViewState;
	readonly contents: string | AssetFileContents | { kind: "text"; oldText: string; newText: string };
	readonly aiStage: Awaited<ReturnType<GitTuiHost["aiStage"]>>;
	readonly generateCommitMessage: Awaited<ReturnType<GitTuiHost["generateCommitMessage"]>>;
}

type Mutable = { -readonly [K in keyof GitViewState]: GitViewState[K] };

/** One turn of the event loop (pending promise chains run to their next macrotask). */
const turn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/** Let pending promises and short async chains finish. */
async function settle(rounds = 8): Promise<void> {
	for (let i = 0; i < rounds; i++) await turn();
}

/** The capture's repository: stage/unstage move files, discard drops them, commit empties staged. */
function fakeModel(inputs: Pick<AppInputs, "model" | "contents">): GitTuiModel {
	const state = structuredClone(inputs.model) as Mutable;
	let dirty = false;
	const move = (files: readonly ChangedFile[] | undefined, from: "unstaged" | "staged", to: "unstaged" | "staged") => {
		const moving = files ?? state[from];
		const keys = new Set(moving.map(file => file.path));
		state[from] = state[from].filter(file => !keys.has(file.path));
		state[to] = [...state[to], ...moving.map(file => ({ ...file, area: to }))];
		dirty = true;
	};
	const model: GitTuiModel = {
		get cwd() {
			return state.cwd;
		},
		get branch() {
			return state.branch;
		},
		get clean() {
			return state.clean;
		},
		get unstaged() {
			return state.unstaged;
		},
		get staged() {
			return state.staged;
		},
		get headCommit() {
			return state.headCommit;
		},
		refresh: async () => {
			const changed = dirty;
			dirty = false;
			return changed;
		},
		loadChangeStats: async () => false,
		loadHeadFiles: async () => false,
		streamContents: async (): Promise<FileContents> => {
			// The capture showed its first frame before the contents arrived.
			await turn();
			const contents = inputs.contents;
			if (typeof contents === "string") throw new Error("git failed:\n  bad object");
			if (contents.kind === "asset") return contents;
			return {
				kind: "text",
				oldText: contents.oldText,
				newText: contents.newText,
				streamResult: undefined as never,
			};
		},
		stage: async files => move(files, "unstaged", "staged"),
		unstage: async files => move(files, "staged", "unstaged"),
		discard: async files => {
			const keys = new Set(files.map(file => file.path));
			state.unstaged = state.unstaged.filter(file => !keys.has(file.path));
			state.staged = state.staged.filter(file => !keys.has(file.path));
			dirty = true;
		},
		commit: async () => {
			state.staged = [];
			dirty = true;
		},
		applyPatch: async () => {},
	};
	return model;
}

/** A dirty tree with one unstaged file whose diff is `contents`, or a clean tree at `headCommit`. */
function fixtureModel(contents: AppInputs["contents"], headCommit: GitViewState["headCommit"] = null): GitTuiModel {
	const unstaged: ChangedFile[] = headCommit ? [] : [{ path: "fixture.txt", kind: "modified", area: "unstaged" }];
	return fakeModel({
		model: { cwd: "/fixture", branch: "test", clean: !!headCommit, unstaged, staged: [], headCommit },
		contents,
	});
}

/** A host whose AI features must not run. */
function offlineHost(model: GitTuiModel): GitTuiHost {
	return {
		model,
		createAvatarSource: () => ({ get: () => null }),
		aiStage: async () => {
			throw new Error("unexpected AI stage");
		},
		generateCommitMessage: async () => {
			throw new Error("unexpected commit generation");
		},
	};
}

/** The real fullscreen entry on a memory terminal; no repository operation can reach live Git. */
async function withGitScreen(run: (term: ModeTerminal, app: GitAppModel, closed: Promise<void>) => Promise<void>) {
	ensureTheme();
	const term = createModeTerminal({ columns: 140, rows: 32 });
	const shell = term.frame.shell;
	await term.start();
	shell.setInlineMouse("any");
	const model = fixtureModel({ kind: "asset", old: { kind: "empty" }, new: { kind: "binary", byteLength: 1 } });
	const closed = presentGitApp(shell, offlineHost(model));
	const view = shell.overlays.top()!.node.children()[0]!;
	const app = (view.props() as { term: { app: GitAppModel } }).term.app;
	try {
		await term.waitFor(screen => screen[0]?.includes("Stage File") === true);
		await run(term, app, closed);
	} finally {
		app.quit();
		await closed;
		await shell.stop();
		shell.surface.dispose();
		term.dispose();
	}
}

it("draws the shortcuts as bare text over four fifths of the screen, hiding the app beneath", () =>
	withGitScreen(async (term, app, closed) => {
		term.feed("?");
		await term.waitFor(screen => screen.some(row => row.includes("Move the selection")));
		const screen = term.screen();
		const at = screen.findIndex(row => row.includes("Keyboard shortcuts"));
		// 112 of 140 columns, centered: no frame around the text, blank to the sheet's right edge.
		expect(screen[at]!.slice(14, 126).trimEnd()).toBe(" Keyboard shortcuts");
		expect(screen.some(row => row[14] === "╭" || row[14] === "│")).toBe(false);
		const move = screen.find(row => row.includes("Move the selection"))!;
		expect(move.slice(14, 126).trim()).toBe("↑ ↓      Move the selection");
		term.press("escape");
		await term.waitFor(() => !app.helpOpen());
		app.quit();
		await closed;
	}));

it("keeps Git keyboard focus across the responsive breakpoint, including under help", () =>
	withGitScreen(async (term, app, closed) => {
		const hover = () => term.engine.encodeMouse({ x: 1, y: 0, action: "move" });
		const shell = term.frame.shell;
		const focus = shell.focused();
		expect(hover()).toBe(""); // Git requests drag, not inline all-motion tracking.
		const stageCol = term.screen()[0]!.indexOf("Stage File") + 5;
		const pressStage = () => term.feed(`\x1b[<0;${stageCol + 1};1M`);
		term.feed("?");
		pressStage(); // A queued report, before the sheet has painted.
		await term.waitFor(screen => screen.some(row => row.includes("Move the selection")));
		pressStage(); // Even a terminal sending reports despite the sheet's request cannot click through it.
		expect(app.model.unstaged.map(file => file.path)).toEqual(["fixture.txt"]);
		term.press("escape");
		await term.waitFor(screen => !screen.some(row => row.includes("Move the selection")));
		pressStage(); // Positive control: the same cell stages the in-memory file without the modal.
		await term.waitFor(screen => screen[0]?.includes("Unstage File") === true);
		term.feed("?");
		term.resize(90, 32);
		term.press("escape");
		await term.waitFor(() => !app.helpOpen());
		expect(shell.focused()).toBe(focus);
		const before = app.focus();
		term.press("tab");
		expect(app.focus()).not.toBe(before);
		term.feed("q");
		await turn();
		expect(shell.overlays.open()).toBe(false);
		await closed;
		expect(shell.focused()).toBe(term.frame.composer.field);
		expect(hover()).not.toBe(""); // The session's all-motion reporting is back.
	}));

describe("a file of 700,000 lines", () => {
	const count = 700_000;
	const text = Array.from({ length: count }, (_, line) => `${line}\n`).join("");

	it.each([
		["added", "", 0],
		["modified", `old\n${text.slice(2)}`, 1],
	])("is shown when it was %s", (_, before, deletions) => {
		const doc = buildDiffDocument(before, text, "long.txt");
		expect([doc.rows.length, doc.deletions]).toEqual([count, deletions]);
		expect(doc.additions).toBe(before === "" ? count : 1);
		expect(unifiedText(doc, true).split("\n").length).toBe(1 + count + deletions);
	});

	it("is shown while it loads, though all of it arrives at once", () => {
		const pane = new DiffPaneModel();
		pane.startStream("long.txt");
		const lines = text.split("\n").slice(0, count);
		const progress = { stableCommonLines: 0 } as FileStreamUpdate["progress"];
		pane.updateStream({ oldLineOffset: 0, oldLines: ["1", "2"], newLineOffset: 0, newLines: [], progress });
		pane.updateStream({ oldLineOffset: 1, oldLines: lines, newLineOffset: 0, newLines: lines, progress });
		expect(pane.streaming?.oldLines.length).toBe(count + 1);
		expect(pane.streaming?.newLines.length).toBe(count);
	});
});

it("says in the pane why a file cannot be shown", () =>
	withGitScreen(async (term, app) => {
		app.model.streamContents = async () =>
			({
				kind: "text",
				newText: "",
				get oldText(): string {
					throw new Error("this file\ncannot be aligned");
				},
			}) as never;
		await app.refresh(true);
		await term.waitFor(screen => screen.some(row => row.includes("this file cannot be aligned")));
		expect([app.pane.state, app.pane.emptyMessage]).toEqual(["empty", "this file cannot be aligned"]);
	}));

it("says in the pane why a file cannot be compared again without whitespace", () =>
	withGitScreen(async (term, app) => {
		let broken = false;
		app.model.streamContents = async () =>
			({
				kind: "text",
				newText: "b\n",
				get oldText(): string {
					if (broken) throw new Error("this file cannot be aligned");
					return "a\n";
				},
			}) as never;
		await app.refresh(true);
		await term.waitFor(() => app.pane.state === "ready");
		broken = true;
		term.press("b");
		await term.waitFor(screen => screen.some(row => row.includes("this file cannot be aligned")));
		expect([app.pane.state, app.pane.emptyMessage]).toEqual(["empty", "this file cannot be aligned"]);
	}));

it("shows only the reason in the native pane when the picked file cannot be shown", async () => {
	ensureTheme();
	await using ui = await nativeShell();
	const model = fixtureModel({
		kind: "text",
		newText: "",
		get oldText(): string {
			throw new Error("this file cannot be aligned");
		},
	});
	const closed = presentGitApp(ui.shell, offlineHost(model));
	await settle();
	const shown = ui.children(ui.node("col", "empty"));
	expect(JSON.stringify(shown.map(node => node.p))).toContain("this file cannot be aligned");
	expect(shown).toHaveLength(1);
	ui.type("q");
	await closed;
});

it("routes bracketed paste to the active Git field only", () =>
	withGitScreen(async (term, app) => {
		term.paste("cqs");
		expect(app.sidebar.summary().text).toBe("");
		expect(app.sidebar.editing()).toBeUndefined();

		term.feed("c");
		term.type("ab");
		term.press("left");
		term.paste("fix\r\nit");
		expect(app.sidebar.summary()).toEqual({ text: "afixitb", cursor: 6 });
		term.press("enter");
		term.paste("first\r\nsecond");
		// Input behind an Enter is delivered on the next event-loop turn, to whatever the Enter focused.
		await Bun.sleep(5);
		expect(app.sidebar.description().text).toBe("first\nsecond");

		const section = term.screen().findIndex(row => row.includes("Unstaged Files"));
		expect(section).toBeGreaterThan(0);
		term.mouse({ x: 137, y: section }); // wand at the right end of the unstaged section
		expect(app.sidebar.editing()).toBe("stage-ai-input");
		term.paste("tests only");
		expect(app.sidebar.aiPrompt().text).toBe("tests only");
		expect(app.model.staged).toEqual([]);
	}));

it("sends Tern the toolbar and sidebar as buttons whose clicks stage and close", async () => {
	ensureTheme();
	await using ui = await nativeShell();
	const model = fixtureModel({ kind: "text", oldText: "a\n", newText: "b\n" });
	const closed = presentGitApp(ui.shell, offlineHost(model));
	await settle();
	expect(ui.node("button", "prev-hunk").p).toEqual({
		role: "omp.app.ibtn",
		variant: "quiet",
		icon: "chev-up",
		title: "Previous change (⌥↑)",
		aria: "Previous change (⌥↑)",
		actions: { click: "prev-hunk" },
	});
	expect(ui.node("button", "stage-file").p).toEqual({
		role: "omp.btn",
		text: "Stage file",
		title: "Stage fixture.txt",
		keys: ["s"],
		actions: { click: "stage-file" },
	});
	expect(ui.node("button", "stage-all").p).toMatchObject({ role: "omp.app.qbtn", variant: "quiet", size: "sm" });
	expect(ui.node("button", "ai").p).toMatchObject({
		role: "omp.app.ibtn",
		icon: "wand",
		aria: "Stage by description",
	});
	expect(ui.node("tabs", "views").p.variant).toBe("segmented");
	expect(ui.node("tabs", "style").p.variant).toBe("segmented");
	expect(ui.node("button", "commit").p).toMatchObject({ role: "omp.btn", text: "Generate message" });

	ui.click("button", "stage-file");
	await settle();
	expect(model.staged.map(file => file.path)).toEqual(["fixture.txt"]);
	expect(ui.node("button", "stage-file").p).toMatchObject({ text: "Unstage file", title: "Unstage fixture.txt" });
	expect(ui.node("button", "unstage-all").p.text).toBe("Unstage all");

	ui.click("button", "close");
	await closed;
	expect(ui.shell.overlays.open()).toBe(false);
});

it("keeps typing in the Git commit summary after a click into the field", async () => {
	ensureTheme();
	await using ui = await nativeShell();
	const model = fixtureModel({ kind: "text", oldText: "a\n", newText: "b\n" });
	const closed = presentGitApp(ui.shell, offlineHost(model));
	await settle();
	ui.click("text", "summary");
	await settle();
	const field = () => ui.node("input");
	expect(ui.surface().focus).toBe(field().id);
	ui.send({ ev: "focus", sf: ui.sf, id: field().id });
	for (const letter of "fix") {
		ui.type(letter);
		await settle();
		expect(ui.surface().focus).toBe(field().id);
	}
	expect(field().p.text).toBe("fix");
	// The keys still reach the app's own shortcuts from the field.
	ui.type("\t");
	await settle();
	expect(ui.surface().focus).toBeNull();
	ui.type("q");
	await closed;
	expect(ui.shell.overlays.open()).toBe(false);
});

it("scrolls the focused Git commit diff with arrow and page keys without switching files", async () => {
	ensureTheme();
	await using ui = await nativeShell();
	ui.send({ ev: "features", features: ["aside", "settle", "scroll"] });
	const model = fixtureModel(
		{
			kind: "text",
			oldText: "",
			newText: Array.from({ length: 100 }, (_, line) => `Added line ${line + 1}\n`).join(""),
		},
		{
			sha: "0123456789",
			shortSha: "0123456",
			subject: "Change two files",
			body: "",
			authorName: "Test",
			authorEmail: "test@example.com",
			authorDate: "2026-01-01T00:00:00Z",
			parents: ["1234567890"],
			files: [
				{ path: "a.txt", kind: "added", area: "commit" },
				{ path: "b.txt", kind: "added", area: "commit" },
			],
			filesLoaded: true,
		},
	);
	const closed = presentGitApp(ui.shell, offlineHost(model));
	await settle();
	const diff = ui.node("diff");
	expect(diff.p.path).toBe("a.txt");
	ui.type("\x1b[A");
	expect(ui.scrolls()).toEqual([]);

	ui.type("\r");
	await settle();
	for (const key of ["\x1b[B", "\x1b[A", "\x1b[6~", "\x1b[6~", "\x1b[5~", "G", "g"]) {
		ui.type(key);
		await settle();
	}
	expect(ui.scrolls()).toEqual([
		[diff.id, "line-down"],
		[diff.id, "line-up"],
		[diff.id, "page-down"],
		[diff.id, "page-down"],
		[diff.id, "page-up"],
		[diff.id, "end"],
		[diff.id, "start"],
	]);
	expect(ui.node("diff").p.path).toBe("a.txt");

	ui.type("]");
	await settle();
	expect(ui.node("diff").p.path).toBe("b.txt");
	ui.type("q");
	await closed;
});

/** SGR mouse bytes as a pointer event (0-based cells). */
