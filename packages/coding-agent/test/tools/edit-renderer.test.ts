import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { createCheckoutNotice } from "../../src/edit/checkout-notice";
import { initWorktreeFixture } from "../helpers/git-worktree";
import { SYMLINKS_USABLE } from "../helpers/symlink-support";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, getEditStore } from "@oh-my-pi/pi-coding-agent/edit";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { TempDir } from "@oh-my-pi/pi-utils";
import { editToolPresenter } from "../../src/ui/tools/edit";
import { printRows } from "../../src/ui/print-rows";
import { ToolBlock, ToolCall, type ToolCallResult } from "../../src/ui/transcript/tool-block";
import { toolCall } from "../helpers/tool-text";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
});

interface CardOptions {
	readonly editMode?: string;
	readonly expanded?: boolean;
	readonly width?: number;
	/** Extra render context the host threads (edit previews). */
	readonly context?: Readonly<Record<string, unknown>>;
	/** Wire tool name (default `edit`). */
	readonly name?: string;
}

/** The card's non-blank rows (escapes kept) for `call`. */
function rows(call: ToolCall, options: CardOptions): string[] {
	return printRows(() => ToolBlock({ call }), options.width ?? 160).filter(row => Bun.stripANSI(row).trim() !== "");
}

function plain(lines: readonly string[]): string[] {
	return lines.map(line => Bun.stripANSI(line));
}

/** An edit call whose args are still streaming. */
function streamingCall(args: unknown, options: CardOptions = {}): ToolCall {
	const call = new ToolCall({ id: "call-1", name: options.name ?? "edit", args });
	call.setRenderContext({ ...(options.editMode ? { editMode: options.editMode } : {}), ...options.context });
	if (options.expanded) call.setExpanded(true);
	return call;
}

/** The streaming call card's plain text. */
function callText(args: unknown, options: CardOptions = {}): string {
	return plain(rows(streamingCall(args, options), options)).join("\n");
}

/** The settled result card's non-blank rows (escapes kept). */
function resultRows(result: ToolCallResult, args: unknown, options: CardOptions = {}): string[] {
	const call = toolCall({
		name: options.name ?? "edit",
		args,
		result,
		expanded: options.expanded,
		renderContext: { ...(options.editMode ? { editMode: options.editMode } : {}), ...options.context },
	});
	return rows(call, options);
}

function makeEditSession(cwd: string) {
	return {
		cwd,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getArtifactsDir: () => null,
		settings: Settings.isolated({ "edit.enforceSeenLines": false }),
	};
}

async function checkoutFixture(temp: TempDir, withRelease = false) {
	const { cwd, paths } = await initWorktreeFixture(temp, [
		{ name: "preview", branch: "preview" },
		...(withRelease ? [{ name: "release", branch: "release" }] : []),
	]);
	const session = makeEditSession(cwd);
	const hashline = new EditTool(session, "hashline");
	const replace = async (file: string, before = "before", after = "after", from = cwd) => {
		const args = { path: file, old_string: before, new_string: after };
		const result = await new EditTool(makeEditSession(from), "replace").execute("replace", args);
		return { result, rendered: plain(resultRows(result, args, { editMode: "replace" })).join("\n") };
	};
	const edit = async (...entries: [file: string, content: string, operation: string][]) => {
		const input = entries
			.map(([file, content, operation]) => {
				const tag = getEditStore(session).recordSnapshot(path.resolve(cwd, file), content);
				return `[${file}#${tag}]\n${operation}\n`;
			})
			.join("");
		const res = await hashline.execute("edit", { input });
		expect(res.isError).toBeUndefined();
		return res;
	};
	return { cwd, paths, target: path.join(paths.preview, "lesson.txt"), replace, edit };
}

const checkoutNotice = "Edited worktree: preview (session: main)";
const lesson = "before\n";
const preview = {
	editMode: "hashline" as const,
	context: { editDiffPreview: { error: "No changes would be made to WRONG.ts." } },
};

function diffRows(diff: string, options: CardOptions = {}, details: { path?: string; firstChangedLine?: number } = {}) {
	return resultRows(
		{ content: [], details: { diff, op: "update", ...details } },
		{ file_path: details.path ?? "demo.ts" },
		{ editMode: "hashline", ...options },
	);
}

describe("edit tool card", () => {
	it("names the sibling Git worktree edited without modifying the session checkout", async () => {
		using temp = TempDir.createSync("omp-edit-checkout-");
		const f = await checkoutFixture(temp);
		expect((await f.replace(f.target)).rendered).toContain(checkoutNotice);
		expect(await Bun.file(f.target).text()).toBe("after\n");
		const local = path.join(f.cwd, "lesson.txt");
		expect(await Bun.file(local).text()).toBe(lesson);
		expect((await f.replace("lesson.txt")).rendered).not.toContain("Edited worktree:");
		expect(await Bun.file(local).text()).toBe("after\n");
	});

	it.skipIf(!SYMLINKS_USABLE)("attributes symlinked sessions and writes but not deletion of a symlink", async () => {
		using temp = TempDir.createSync("omp-edit-symlink-");
		const f = await checkoutFixture(temp);
		const alias = temp.join("alias");
		await fs.symlink(f.cwd, alias);
		expect((await f.replace(f.target, "before", "via-alias", alias)).result.details?.checkoutNotice).toBe(
			checkoutNotice,
		);
		const link = path.join(f.cwd, "link.txt");
		await fs.symlink(f.target, link);
		expect((await f.replace("link.txt", "via-alias", "via-link")).result.details?.checkoutNotice).toBe(
			checkoutNotice,
		);
		expect(await Bun.file(f.target).text()).toBe("via-link\n");
		expect((await f.edit(["link.txt", "via-link\n", "REM"])).details?.checkoutNotice).toBeUndefined();
		await expect(fs.lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await Bun.file(f.target).exists()).toBe(true);
	});

	it("attributes moves between two sibling worktrees, to the session, and from the session", async () => {
		using temp = TempDir.createSync("omp-edit-move-");
		const f = await checkoutFixture(temp, true);
		const release = path.join(f.paths.release, "moved.txt");
		const local = path.join(f.cwd, "returned.txt");
		for (const [from, to, attribution] of [
			[f.target, release, "moved preview → release"],
			[release, local, "moved from release"],
			[local, f.target, "moved to preview"],
		] as const) {
			const result = await f.edit([from, lesson, `MV ${to}`]);
			expect(result.details?.checkoutNotice).toBe(`Edited worktree: ${attribution} (session: main)`);
		}
	});

	it("does not report a worktree edit on a hashline no-op", async () => {
		using temp = TempDir.createSync("omp-edit-noop-");
		const f = await checkoutFixture(temp);
		const result = await f.edit([f.target, lesson, "PUT 1.=1:\n+before"]);
		expect(result.details?.checkoutNotice).toBeUndefined();
		expect(result.content.map(c => (c.type === "text" ? c.text : "")).join("\n")).not.toContain("Edited worktree:");
	});

	it.skipIf(!SYMLINKS_USABLE)(
		"keeps a batched symlink move's notice even if a later removal deletes the referent",
		async () => {
			using temp = TempDir.createSync("omp-edit-batch-");
			const f = await checkoutFixture(temp);
			await fs.symlink(f.target, path.join(f.cwd, "dest-link.txt"));
			const result = await f.edit(["lesson.txt", lesson, "MV dest-link.txt"], [f.target, lesson, "REM"]);
			expect(result.details?.perFileResults?.map(file => file.checkoutNotice)).toEqual([
				"Edited worktree: moved to preview (session: main)",
				checkoutNotice,
			]);
		},
	);

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("does not fail a completed edit when session HEAD is unreadable during checkout attribution", async () => {
		using temp = TempDir.createSync("omp-edit-unreadable-head-");
		const f = await checkoutFixture(temp);
		const { cwd, target } = f;

		const notice = createCheckoutNotice(cwd);
		await fs.rm(path.join(cwd, ".git", "HEAD"));
		expect(notice?.({ path: target })).toBeUndefined();

		// Restore HEAD and verify EditTool.execute still succeeds if headSync() throws after write.
		await Bun.write(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
		const originalGit = vcs.git;
		vi.spyOn(vcs, "git").mockImplementation(dir => {
			const repo = originalGit(dir);
			if (!repo || dir !== cwd) return repo;
			return Object.assign(Object.create(Object.getPrototypeOf(repo)), repo, {
				info: () => repo.info(),
				headSync: () => {
					throw new Error("HEAD unreadable");
				},
			});
		});

		const { result } = await f.replace(target);
		expect(result.isError).toBeUndefined();
		expect(result.details?.checkoutNotice).toBeUndefined();
		expect(await Bun.file(target).text()).toBe("after\n");
	});

	it("shows the target path from partial JSON while edit args stream", () => {
		expect(
			callText({ __partialJson: '{"path":"src/edit.ts","old_string":"before' }, { editMode: "replace" }),
		).toContain("src/edit.ts");
	});

	it("does not report a leading blank line as hidden content", () => {
		const rendered = callText(
			{ file_path: "/tmp/leading-blank.ts", previewDiff: "\n+1|first-added\n+2|second-added" },
			{ editMode: "replace", width: 200 },
		);
		expect(rendered).toContain("first-added");
		expect(rendered).toContain("second-added");
		expect(rendered).not.toContain("content above");
	});

	it("keeps the newest lines of a huge streaming preview without counting the discarded prefix", () => {
		const diff = [
			"@@ -1,10000 +1,12 @@",
			...Array.from({ length: 10_000 }, (_, index) => `-hidden-line-${index + 1}`),
			...Array.from({ length: 12 }, (_, index) => `+visible-tail-${index + 1}`),
			"",
			"",
		].join("\n");
		const rendered = callText(
			{ file_path: "/tmp/large-preview.ts", previewDiff: diff },
			{ editMode: "replace", width: 200 },
		);
		expect(rendered).toContain("visible-tail-12");
		expect(rendered).not.toContain("hidden-line-10000");
		expect(rendered).not.toContain("more hunks");
	});

	it("names an apply_patch payload's files whatever the live edit mode (an imported Codex patch)", () => {
		const input =
			"*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** Add File: src/b.ts\n+b\n*** End Patch";
		for (const editMode of ["sloppy", "hashline", "replace"]) {
			const rendered = callText({ input }, { editMode });
			expect(rendered).toContain("src/a.ts");
			expect(rendered).toContain("(+1 more)");
		}
	});

	it("keeps the expanded live preview on the bounded window", () => {
		const diff = Array.from({ length: 40 }, (_, index) => `+window-line-${index + 1}`).join("\n");
		const rendered = callText(
			{ file_path: "/tmp/expanded-preview.ts", previewDiff: diff },
			{ editMode: "replace", expanded: true, width: 200 },
		);
		// The live preview stays on 896c4bb17b7's viewport window even expanded: a
		// taller card re-renders the whole diff on every frame while streaming, and
		// rows past the viewport could not be reached in a short terminal anyway.
		// The whole pending diff reviews in the approval dialog's Details.
		expect(rendered).toContain("content above");
		expect(rendered).toContain("window-line-40");
		expect(rendered).not.toContain("window-line-1\n");
	});

	it("counts extra sloppy sections in the streaming call header", () => {
		const input = "@@:open a.ts\n@@:find\nfoo\n@@:rep\n@@:open b.ts\n@@:find\nbar\n@@:rep";
		const rendered = callText({ input }, { editMode: "sloppy" });
		expect(rendered).toContain("a.ts");
		expect(rendered).toContain("(+1 more)");
	});

	it("never serves lagged streamed header facts to final args or to another call", () => {
		const state = {
			expanded: false,
			isPartial: true,
			argsComplete: false,
			executionStarted: false,
			renderContext: { editMode: "hashline" },
		};
		const activity = editToolPresenter.activity!;
		const first = "[a.ts]\nPUT >$:\n+one\n";
		const grown = `${first}[b.ts]\nPUT >$:\n+two\n`;
		// The reveal hands over a fresh args object per frame; header facts may
		// lag behind the stream while it grows.
		expect(activity({ input: first, __partialJson: first } as never, state).detail).toContain("a.ts");
		activity({ input: grown, __partialJson: grown } as never, state);
		// Final args (no raw stream prefix) always derive exact facts.
		expect(activity({ input: grown } as never, { ...state, isPartial: false, argsComplete: true }).detail).toContain(
			"(+1 more)",
		);

		const other = "[c.ts]\nPUT >$:\n+three\n";
		activity({ input: first, __partialJson: first } as never, state);
		// A payload that does not extend the cached one is another call: exact facts.
		const summary = activity({ input: other, __partialJson: other } as never, state);
		expect(summary.detail).toContain("c.ts");
		expect(summary.detail).not.toContain("a.ts");
	});

	it.each([
		["[src/a.ts]", "src/a.ts"],
		["[foo bar.ts]", "foo bar.ts"],
		["['baz qux.ts']", "baz qux.ts"],
		["[a/b/c.ts", "a/b/c.ts"],
		["*** Begin Patch\n[src/envelope.ts]", "src/envelope.ts"],
	])("shows a clean streaming hashline header from %s", (header, name) => {
		const rendered = callText({ input: `${header}\nPUT >$:\n+// preview` }, { editMode: "hashline", expanded: true });
		expect(rendered).toContain(name);
		expect(rendered).not.toContain(`[${name}`);
		expect(rendered).not.toMatch(/The first line of the patch must be|PUT >\$|\*\*\* Begin Patch/);
	});

	it("uses the hashline input header for a completed result without a details path", () => {
		const result: ToolCallResult = { content: [], details: { diff: "+1|// preview", op: "update" } };
		const [header] = plain(
			resultRows(result, { input: "[src/edit.ts]\nPUT >$:\n+// preview" }, { editMode: "hashline" }),
		);
		expect(header).toContain("src/edit.ts");
	});

	it("uses full paths when possible, middle-eliding narrow headers without a line suffix", () => {
		const path = "/tmp/project/packages/coding-agent/test/modes/components/transcript-container.test.ts";
		for (const [width, name] of [
			[160, "packages/coding-agent/test/modes/components/transcript-container.test.ts"],
			[72, "container.test.ts"],
		] as const) {
			const [header] = plain(diffRows("+1│const value = 2;", { width }, { path, firstChangedLine: 251 }));
			expect(header).toContain(name);
			expect(header).not.toContain(":251");
			if (width === 72) expect(header).toContain("…");
		}
	});

	it.each([
		["settled hashline", "hashline", { input: "[demo.ts#ABCD]\nPUT 2-2:\n+const value = 2;" }, false],
		["raw hashline", "hashline", { __partialJson: "[demo.ts#ABCD]\nPUT 2-2:\n+const value = 2;\n" }, true],
		["apply_patch", "apply_patch", { input: "*** Begin Patch" }, true],
	] as const)("draws a native preview diff for %s", (_kind, editMode, args, streaming) => {
		const call = streamingCall(args, { editMode });
		call.updateStreamPreview({
			generation: 1,
			streaming,
			files: [{ path: "demo.ts", diff: "-2│const value = 1;\n+2│const value = 2;", firstChangedLine: 2 }],
		});
		const rendered = plain(rows(call, {})).join("\n");
		expect(rendered).toContain("const value = 2;");
		expect(rendered).not.toContain("No changes would be made");
	});

	it("uses raw replacement text only as the replace-mode streaming fallback", () => {
		expect(callText({ file_path: "a.ts", new_string: "plain streamed text" }, { editMode: "replace" })).toContain(
			"plain streamed text",
		);
		expect(callText({ input: "plain streamed text" }, { editMode: "hashline" })).not.toContain("plain streamed text");
	});

	it("sanitizes the replace-mode streaming text", () => {
		const call = streamingCall(
			{ file_path: "a.ts", new_string: "l1\r\nl2\x07\nl3\x1b[2J\n" },
			{ editMode: "replace" },
		);
		const raw = rows(call, {}).join("\n");
		expect(raw).not.toContain("\x07");
		expect(raw).not.toContain("\x1b[2J");
		expect(raw).not.toContain("\r");
		expect(Bun.stripANSI(raw)).toContain("l2");
	});

	it("renders change stats only inline on the result header", () => {
		const lines = plain(diffRows(" 115│ ctx\n-116│ old\n+117│ new one\n+118│ new two"));
		expect(lines[0]).toContain("demo.ts");
		expect(lines[0]).toContain("+2");
		expect(lines[0]).toContain("-1");
		expect(lines[1]).toContain("115│ ctx");
		expect(lines.filter(line => line.includes("+2") && line.includes("-1"))).toHaveLength(1);
	});

	it("bounds a completed diff with a single oversized hunk", () => {
		const diff = Array.from({ length: 1_000 }, (_, i) => `+${i + 1}│line ${i}`).join("\n");
		const rendered = plain(diffRows(diff)).join("\n");
		expect(rendered).not.toContain("line 999");
		expect(rendered).toContain("more lines");
	});

	it("bounds every line to the completed card's width", () => {
		const width = 48;
		const lines = plain(diffRows("+1│const renamedIdentifier = computeValueFromSomeVeryLongInputName();", { width }));
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
	});

	it("never leaks a stale no-change preview into multi-file delete or move results", () => {
		const paths = ["scripts/a.ts", "scripts/b.ts"];
		const rendered = plain(
			resultRows(
				{
					content: [],
					details: {
						diff: "",
						perFileResults: paths.map(path => ({ path, diff: "", op: "delete", oldText: "x\n" })),
					},
				},
				{},
				preview,
			),
		).join("\n");
		expect(rendered).toContain("Delete");
		expect(rendered).not.toContain("No changes");
		for (const path of paths) expect(rendered).toContain(path);

		const moved = plain(
			resultRows(
				{ content: [], details: { diff: "", op: "update", path: "b.ts", move: "b.ts", sourcePath: "a.ts" } },
				{ input: "[a.ts#1a2b]\nMV b.ts" },
				preview,
			),
		);
		expect(moved[0]).toMatch(/a\.ts.*→.*b\.ts/);
		expect(moved.join("\n")).not.toContain("No changes");
	});

	it("names the result's own file when nothing changed", () => {
		const rendered = plain(diffRows("", preview, { path: "scripts/real.ts" })).join("\n");
		expect(rendered).toContain("No changes were made");
		expect(rendered).toContain("scripts/real.ts");
		expect(rendered).not.toContain("WRONG");
	});

	it("shortens home paths in preview and final error displays", () => {
		const home = path.join(os.tmpdir(), "omp-edit-home");
		const target = path.join(home, "repo", "a.txt");
		const spy = vi.spyOn(os, "homedir").mockReturnValue(home);
		try {
			const previewError = callText(
				{ file_path: target },
				{ editMode: "replace", context: { editDiffPreview: { error: `No changes would be made to ${target}.` } } },
			);
			expect(previewError).toContain("~/repo/a.txt");
			expect(previewError).not.toContain(home);

			const error = `Update operation requires diff (hunks): ${target} has no diff. Add @@ hunks to the entry's diff, or use op=delete to remove the file. Put \`diff\` first in the entry, before \`op\`. No file was changed.`;
			const finalError = plain(
				resultRows(
					{
						content: [{ type: "text", text: error }],
						details: { diff: "", op: "update", path: target },
						isError: true,
					},
					{ file_path: target },
					{ editMode: "patch" },
				),
			).join("\n");
			expect(finalError).toContain("~/repo/a.txt");
			expect(finalError).not.toContain(home);
		} finally {
			spy.mockRestore();
		}
	});
});

describe("edit tool card diff line wrapping", () => {
	const expanded = { expanded: true, width: 100 };
	const replacement = (oldLine: string, newLine: string) => diffRows(`-42|${oldLine}\n+42|${newLine}`, expanded);

	/** Net SGR inverse state after scanning a row; 38/48 extended-color args must not be misread as attribute 7. */
	function inverseActiveAtRowEnd(row: string): boolean {
		let inverse = false;
		for (const match of row.matchAll(/\x1b\[([0-9;]*)m/g)) {
			const params = match[1]!.split(";");
			for (let i = 0; i < params.length; i++) {
				const param = params[i];
				if (param === "38" || param === "48") {
					i += params[i + 1] === "2" ? 4 : params[i + 1] === "5" ? 2 : 0;
				} else if (param === "" || param === "0") inverse = false;
				else if (param === "7") inverse = true;
				else if (param === "27") inverse = false;
			}
		}
		return inverse;
	}

	it("keeps both sides and closes inverse video on each wrapped replacement row", () => {
		const rows = replacement(
			`    ${"outdated ledger entry ".repeat(20)} OLD_TAIL`,
			`    ${"new festival logistics ".repeat(20)} NEW_TAIL`,
		);
		const text = plain(rows).join("\n");
		expect(text).toContain("OLD_TAIL");
		expect(text).toContain("NEW_TAIL");
		for (const row of rows) {
			expect(visibleWidth(row)).toBeLessThanOrEqual(100);
			expect(inverseActiveAtRowEnd(row)).toBe(false);
		}
	});

	it("renders ill-formed UTF-16 replacements natively", () => {
		const text = plain(replacement("alpha \ud800 beta", "alpha \ud801 beta")).join("\n");
		expect(text).toContain("42");
		expect(text).toContain("+");
	});

	it.each(["|", "   |", "123|"])("wraps pipe-ish errors without inventing a diff gutter: %s", prefix => {
		const result: ToolCallResult = {
			content: [{ type: "text", text: `${prefix} ${"diagnostic text ".repeat(14)}` }],
			details: { diff: "", op: "update", path: "demo.ts" },
			isError: true,
		};
		const rows = plain(resultRows(result, { file_path: "demo.ts" }, expanded));
		const body = rows.filter(row => row.includes("diagnostic"));
		expect(body.length).toBeGreaterThanOrEqual(2);
		for (const row of body.slice(1)) expect(row).not.toMatch(/^[│\s]*\|/);
	});
});
