import { beforeAll, describe, expect, test } from "bun:test";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { SidebarAction } from "@oh-my-pi/pi-coding-agent/cli/git-tui/model/sidebar";
import { GitModel } from "../src/cli/git-tui/state";
import { SidebarModel } from "../src/ui/apps/git/sidebar-model";
import { paintSidebar } from "../src/ui/styles/apps/git/sidebar";
import { initGitTuiTheme, withGitRepo } from "./helpers/tcodingagen42";

beforeAll(initGitTuiTheme);

/** A key press as the driver decodes `input` (`j`, ` `, `\r`, `G`). */
function key(input: string): KeyEvent {
	if (input === "\r") return { id: "enter", kind: "press", raw: input };
	if (input === " ") return { id: "space", text: " ", kind: "press", raw: input };
	const lower = input.toLowerCase();
	return { id: input === lower ? input : `shift+${lower}`, text: input, kind: "press", raw: input };
}

/** A real sidebar over a real GitModel, applying raised actions like the app does. */
interface Harness {
	readonly model: GitModel;
	readonly sidebar: SidebarModel;
	readonly actions: SidebarAction[];
	/** Feed each character of each input as a key press. */
	press(...inputs: string[]): void;
	/** Plain painted rows. */
	render(width: number, height: number): string[];
	/** The selection with its identity key dropped. */
	selected(): unknown;
	/** Apply the last raised stage/unstage action the way GitTuiComponent#runAction does. */
	apply(): Promise<void>;
}

async function withSidebar(
	committed: Record<string, string>,
	dirty: Record<string, string>,
	run: (harness: Harness) => Promise<void>,
): Promise<void> {
	await withGitRepo(committed, dirty, async repo => {
		const model = new GitModel(repo);
		await model.refresh();
		const actions: SidebarAction[] = [];
		const sidebar = new SidebarModel(() => model, { onAction: action => actions.push(action) });
		sidebar.reconcile();
		await run({
			model,
			sidebar,
			actions,
			press: (...inputs) => {
				for (const input of inputs) sidebar.handleKey(key(input));
			},
			render: (width, height) =>
				paintSidebar(currentTheme(), sidebar.layout(width, height), width).map(line => Bun.stripANSI(line)),
			selected: () => {
				const target = sidebar.selected();
				if (!target) return undefined;
				if (target.kind === "entry") return { kind: target.entry.kind };
				const { key: _key, ...rest } = target;
				return rest;
			},
			apply: async () => {
				const action = actions.at(-1);
				if (action?.type === "stage") await model.stage(action.selection?.files);
				else if (action?.type === "unstage") await model.unstage(action.selection?.files);
				else throw new Error("no stage/unstage action was raised");
				await model.refresh();
				sidebar.reconcile();
			},
		});
	});
}

/** Three untracked files under two directories: a/one.txt, a/two.txt, b/three.txt. */
const withDirtyRepo = (run: (harness: Harness) => Promise<void>) =>
	withSidebar({ "seed.txt": "seed\n" }, { "a/one.txt": "one\n", "a/two.txt": "two\n", "b/three.txt": "three\n" }, run);

const headerRow = (lines: string[]) => lines.findIndex(line => line.includes("Unstaged Files"));
const paths = (files: readonly { path: string }[]) => files.map(file => file.path).sort();

describe("git tui sidebar staging", () => {
	test("staging a file keeps selection on the next row instead of jumping to the top", async () => {
		await withDirtyRepo(async ({ sidebar, actions, press, apply }) => {
			// Tree order: [Stage All] → dir a/ → a/one.txt → a/two.txt → dir b/ → b/three.txt.
			press("j", "j");
			expect(sidebar.selectedFile?.path).toBe("a/one.txt");

			press(" ");
			expect(actions.at(-1)).toEqual({
				type: "stage",
				selection: {
					files: [expect.objectContaining({ path: "a/one.txt", area: "unstaged" })],
					label: "a/one.txt",
				},
			});
			await apply();

			// Regression: the removed row used to fall back to targets[0] (the Stage All header).
			expect(sidebar.selectedFile).toMatchObject({ path: "a/two.txt", area: "unstaged" });
		});
	});

	test("space stages a directory; on the staged directory s is a no-op and u unstages it", async () => {
		await withDirtyRepo(async ({ model, actions, press, selected, apply }) => {
			press("j", " "); // dir a/
			expect(actions.at(-1)).toEqual({
				type: "stage",
				selection: {
					files: [expect.objectContaining({ path: "a/one.txt" }), expect.objectContaining({ path: "a/two.txt" })],
					label: "a/",
				},
			});
			await apply();
			expect(paths(model.staged)).toEqual(["a/one.txt", "a/two.txt"]);
			expect(paths(model.unstaged)).toEqual(["b/three.txt"]);
			// Selection survives onto the next row of the unstaged section.
			expect(selected()).toEqual({ kind: "dir" });

			// Walk into the staged section: dir b/ → b/three.txt → [Unstage All] → dir a/.
			press("j", "j", "j");
			expect(selected()).toEqual({ kind: "dir" });
			const before = actions.length;
			press("s");
			expect(actions.length).toBe(before);

			press("u");
			expect(actions.at(-1)).toEqual({
				type: "unstage",
				selection: {
					files: [
						expect.objectContaining({ path: "a/one.txt", area: "staged" }),
						expect.objectContaining({ path: "a/two.txt", area: "staged" }),
					],
					label: "a/",
				},
			});
			await apply();
			expect(model.staged).toEqual([]);
			expect(paths(model.unstaged)).toEqual(["a/one.txt", "a/two.txt", "b/three.txt"]);
		});
	});

	test("staging a directory with mixed tracked and untracked files stages both", async () => {
		await withSidebar(
			{ "a/tracked.txt": "before\n" },
			{ "a/tracked.txt": "after\n", "a/new.txt": "new\n" },
			async ({ sidebar, model, actions, press, selected, apply }) => {
				// Targets: [Stage All] → dir a/ → a/tracked.txt → a/new.txt.
				press("j");
				expect(selected()).toEqual({ kind: "dir" });
				press("j", "j");
				expect(sidebar.selectedFile?.path).toBe("a/new.txt");

				press("k", "k", " ");
				expect(actions.at(-1)).toMatchObject({ type: "stage", selection: { label: "a/" } });
				await apply();
				expect(paths(model.staged)).toEqual(["a/new.txt", "a/tracked.txt"]);
				expect(model.unstaged).toEqual([]);
			},
		);
	});

	test("clicking the section header label folds it instead of staging everything", async () => {
		await withDirtyRepo(async ({ sidebar, actions, press, render, selected }) => {
			const row = headerRow(render(40, 30));

			// Regression (#e0a92099dd follow-up): a label click used to stage the whole changeset.
			sidebar.handleClick(row, 2);
			expect(actions).toEqual([]);
			expect(selected()).toEqual({ kind: "section", area: "unstaged" });

			// Folded: chevron flips and the section's rows leave render + keyboard nav.
			const folded = render(40, 30);
			expect(folded[row]).toContain("▸ Unstaged Files");
			expect(folded.some(line => line.includes("one.txt"))).toBe(false);
			press("j");
			expect(selected()).toEqual({ kind: "section", area: "staged" });

			press("k");
			sidebar.handleClick(row, 2);
			const unfolded = render(40, 30);
			expect(unfolded[row]).toContain("▾ Unstaged Files");
			expect(unfolded.some(line => line.includes("one.txt"))).toBe(true);
		});
	});

	test("only the header pill stages everything; selection stays on the header", async () => {
		await withDirtyRepo(async ({ sidebar, actions, render, selected }) => {
			const lines = render(40, 30);
			const row = headerRow(lines);
			const pillCol = lines[row]!.indexOf("Stage All");
			expect(pillCol).toBeGreaterThan(0);

			sidebar.handleClick(row, pillCol + 1);
			expect(actions).toEqual([{ type: "stage" }]);
			expect(selected()).toEqual({ kind: "section", area: "unstaged" });
		});
	});

	test("wheel scroll away from the selection survives idle re-renders", async () => {
		await withDirtyRepo(async ({ sidebar, press, render }) => {
			// Select the last file so the follow-selection clamp scrolls the list down.
			press("j", "j", "j", "j", "j");
			expect(sidebar.selectedFile?.path).toBe("b/three.txt");
			expect(render(40, 12)[0]).not.toContain("file change");

			// An idle re-render (2s refresh tick) must not snap back to the selection.
			sidebar.handleWheel(-4);
			render(40, 12);
			expect(render(40, 12)[0]).toContain("file change");

			// An explicit selection change still pulls the row into view.
			press("j");
			expect(render(40, 12).some(line => line.includes("Staged Files"))).toBe(true);
		});
	});

	test("empty commit action generates before a populated action commits", async () => {
		await withDirtyRepo(async ({ sidebar, actions, press, selected }) => {
			press("G");
			expect(selected()).toEqual({ kind: "commit-button" });
			press("\r");
			expect(actions.at(-1)).toEqual({ type: "generate" });

			sidebar.setGeneratedCommit({
				type: "fix",
				scope: "git-tui",
				summary: "corrected generated commit flow",
				body: ["Preserved staged-tree analysis."],
			});
			expect(sidebar.summary().text).toBe("fix(git-tui): corrected generated commit flow");
			expect(sidebar.description().text).toBe("- Preserved staged-tree analysis.");

			press("\r");
			expect(actions.at(-1)).toEqual({
				type: "commit",
				message: "fix(git-tui): corrected generated commit flow\n\n- Preserved staged-tree analysis.",
				amend: false,
				stageAll: true,
			});
		});
	});

	test("wand pill opens the AI textbox; enter raises stage-ai, escape and empty prompts raise nothing", async () => {
		await withDirtyRepo(async ({ sidebar, actions, press, render }) => {
			sidebar.setFocused(true);
			const lines = render(44, 30);
			const row = headerRow(lines);
			// Non-nerd preset renders the wand pill as ✦ next to Stage All.
			const wandCol = lines[row]!.indexOf("✦");
			expect(wandCol).toBeGreaterThan(lines[row]!.indexOf("Stage All"));

			// Clicking the wand opens the textbox without staging anything.
			sidebar.handleClick(row, wandCol);
			expect(actions).toEqual([]);
			expect(sidebar.editing()).toBeDefined();
			press(..."abc");
			expect(sidebar.handleEscape()).toBe(true);
			expect(sidebar.aiPrompt().text).toBe("");
			sidebar.handleClick(row, wandCol);
			press("\r");
			expect(actions).toEqual([]);

			sidebar.handleClick(row, wandCol);
			press(..."all comment changes", "\r");
			expect(actions).toEqual([{ type: "stage-ai", prompt: "all comment changes" }]);
			// Submission closes the box and clears the typed prompt.
			expect(sidebar.aiPrompt().text).toBe("");
			expect(render(44, 30).some(line => line.includes("What should we stage?"))).toBe(false);
		});
	});
});
