import { beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { DiffSide, DiffStream } from "@oh-my-pi/pi-natives";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { buildLineSelectionPatch, type DiffBuildOptions } from "@oh-my-pi/pi-coding-agent/cli/git-tui/model/diff-pane";
import type { ChangedFile, FileContents } from "@oh-my-pi/pi-coding-agent/cli/git-tui/model/state";
import { GitModel } from "../src/cli/git-tui/state";
import { DiffPaneModel } from "../src/ui/apps/git/diff-pane-model";
import { buildDiffDocument } from "../src/ui/apps/git/document";
import { paintDiffPane } from "../src/ui/styles/apps/git/diff-pane";
import { initGitTuiTheme, withGitRepo } from "./helpers/tcodingagen42";

const RED_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	"base64",
);
const GRAY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);
const lfsPointer = (oid: string) =>
	`version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${RED_PNG.byteLength}\n`;

beforeAll(initGitTuiTheme);

/** The git app's diff pane, painted in the terminal (no inline images: media sides draw their text). */
class DiffPane extends DiffPaneModel {
	render(width: number, height: number): string[] {
		return paintDiffPane(this, currentTheme(), width, height);
	}
}

const withReviewRepo = (run: (repo: string) => Promise<void>) => withGitRepo({ "seed.txt": "seed\n" }, {}, run);
const git =
	(repo: string) =>
	(strings: TemplateStringsArray, ...values: string[]) =>
		$(strings, ...values)
			.cwd(repo)
			.quiet()
			.text();

/** Stage `data` as `file` in a fresh repo and stream the staged contents. */
async function stagedContents(
	file: string,
	data: string | Uint8Array,
	run: (contents: FileContents, file: ChangedFile, updates: number) => void,
	prepare?: (repo: string) => Promise<void>,
): Promise<void> {
	await withReviewRepo(async repo => {
		await prepare?.(repo);
		await Bun.write(path.join(repo, file), data);
		await git(repo)`git add ${file}`;
		const model = new GitModel(repo);
		await model.refresh();
		const changed = model.staged.find(candidate => candidate.path === file);
		if (!changed) throw new Error(`staged file was not discovered: ${file}`);
		let updates = 0;
		run(await model.streamContents(changed, () => updates++), changed, updates);
	});
}

/** The asset pane's plain text for `contents`. */
function assetText(contents: FileContents, file: ChangedFile, width = 80): string {
	if (contents.kind !== "asset") throw new Error(`${file.path} was not loaded as an asset`);
	const pane = new DiffPane();
	pane.setAsset(file.path, contents.old, contents.new);
	return sanitizeText(pane.render(width, 12).join("\n"));
}

async function streamedDocument(oldText: string, newText: string, options: DiffBuildOptions = {}) {
	const stream = new DiffStream();
	for (const [side, text] of [
		[DiffSide.Old, oldText],
		[DiffSide.New, newText],
	] as const) {
		stream.push(side, text.slice(0, Math.floor(text.length / 2)));
		stream.push(side, text.slice(Math.floor(text.length / 2)));
		stream.finishSide(side);
	}
	const streamResult = await stream.finish(3);
	return buildDiffDocument(stream.text(DiffSide.Old), stream.text(DiffSide.New), "fixture.ts", {
		...options,
		streamResult,
	});
}

/** Commit `original` as seed.txt, then leave `modified` in the worktree. */
async function withModifiedSeed(original: string, modified: string, run: (repo: string) => Promise<void>) {
	await withGitRepo({ "seed.txt": original }, { "seed.txt": modified }, run);
}

describe("git TUI streamed document", () => {
	test("uses an empty base side for a staged added file", async () => {
		await stagedContents("added.ts", "export const added = true;\n", (contents, _file, updates) => {
			if (contents.kind !== "text") throw new Error("staged text file was not diffable");
			expect(contents.oldText).toBe("");
			expect(contents.newText).toBe("export const added = true;\n");
			expect(contents.streamResult.runs.length).toBeGreaterThan(0);
			expect(updates).toBeGreaterThan(0);
		});
	});

	test("applies only the selected adjacent change to the index and reverses it", async () => {
		const original = "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\n";
		const modified = original.replace("line 5\nline 6", "changed 5\nchanged 6");
		await withModifiedSeed(original, modified, async repo => {
			const model = new GitModel(repo);
			const index = () => git(repo)`git show :seed.txt`;
			const patchFor = async (newText: string, direction: "apply" | "revert") => {
				const doc = buildDiffDocument(original, newText, "seed.txt");
				const row = doc.rows.findIndex(item => item.newRaw === "changed 5");
				const patch = buildLineSelectionPatch(doc, row, row, direction);
				if (!patch) throw new Error("selected row produced no patch");
				await model.applyPatch(patch, { cached: true });
			};

			await patchFor(modified, "apply");
			expect((await index()).split("\n").slice(4, 6)).toEqual(["changed 5", "line 6"]);
			await patchFor(await index(), "revert");
			expect(await index()).toBe(original);
			expect(await Bun.file(path.join(repo, "seed.txt")).text()).toBe(modified);
		});
	});

	test("applies a later hunk without staging an earlier hunk", async () => {
		const original = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
		const expected = original.replace("line 40\n", "changed 40\n");
		const modified = expected.replace("line 5\n", "changed 5\n");
		await withModifiedSeed(original, modified, async repo => {
			const doc = buildDiffDocument(original, modified, "seed.txt");
			expect(doc.hunks).toHaveLength(2);
			await new GitModel(repo).applyPatch(doc.hunks[1]!.patch, { cached: true });
			expect(await git(repo)`git show :seed.txt`).toBe(expected);
		});
	});

	test("stages one change past the exact diff limit and leaves the others unstaged", async () => {
		const old = Array.from({ length: 6_000 }, (_, index) => `line ${index + 1}\r`);
		const early = old.with(4, "changed 5\r");
		const middle = old.map((line, index) => (index >= 500 && index < 5_000 ? `rewritten ${index + 1}\r` : line));
		const original = old.join("\n") + "\n";
		const modified = middle.with(4, "changed 5\r").with(5_999, "changed 6000").join("\n");
		await withModifiedSeed(original, modified, async repo => {
			const model = new GitModel(repo);
			await model.refresh();
			const contents = await model.streamContents(model.unstaged[0]!, () => {});
			if (contents.kind !== "text") throw new Error("modified text file was not diffable");
			const doc = buildDiffDocument(contents.oldText, contents.newText, "seed.txt", {
				streamResult: contents.streamResult,
			});
			expect(doc.hunks).toHaveLength(3);
			await model.applyPatch(doc.hunks[0]!.patch, { cached: true });
			expect(await git(repo)`git show :seed.txt`).toBe(early.join("\n") + "\n");

			await git(repo)`git reset -q`;
			const from = doc.rows.findIndex(row => row.newRaw?.startsWith("rewritten "));
			const to = doc.rows.findLastIndex(row => row.newRaw?.startsWith("rewritten "));
			const patch = buildLineSelectionPatch(doc, from, to, "apply");
			if (!patch) throw new Error("selected rows produced no patch");
			await model.applyPatch(patch, { cached: true });
			expect(await git(repo)`git show :seed.txt`).toBe(middle.join("\n") + "\n");
			expect(await Bun.file(path.join(repo, "seed.txt")).text()).toBe(modified);
		});
	});

	test("stages one edit past the exact diff limit when a repeated block joins several in one hunk", async () => {
		const sizes = { header: 50, A: 1_600, B: 2_608, C: 2_000, footer: 50 };
		const file = (blocks: (keyof typeof sizes)[], edited: boolean) =>
			blocks.flatMap(name =>
				Array.from(
					{ length: sizes[name] },
					(_, index) => `${name} line ${index}${edited && index % 301 === 300 ? " edited" : ""}`,
				),
			);
		const old = file(["header", "B", "A", "B", "C", "B", "footer"], false);
		const original = old.join("\n") + "\n";
		const modified = file(["header", "A", "B", "C", "footer"], true).join("\n") + "\n";
		await withModifiedSeed(original, modified, async repo => {
			const doc = buildDiffDocument(original, modified, "seed.txt");
			const joined = doc.hunks
				.map(hunk => hunk.rows.filter(row => row.kind !== "context" && row.newRaw?.endsWith(" edited")))
				.find(edits => edits.length > 1);
			if (!joined) throw new Error("no hunk holds several edits");

			const row = doc.rows.findIndex(item => item.newNum === joined[1]!.newNum);
			const { oldRaw, newRaw } = doc.rows[row]!;
			const before = doc.rows.slice(0, row).filter(item => item.oldRaw !== undefined).length;
			const patch = buildLineSelectionPatch(doc, row, row, "apply");
			if (!patch) throw new Error("selected row produced no patch");
			await new GitModel(repo).applyPatch(patch, { cached: true });
			const expected = old.toSpliced(before, oldRaw === undefined ? 0 : 1, newRaw!);
			expect(await git(repo)`git show :seed.txt`).toBe(expected.join("\n") + "\n");
		});
	});

	test("ignores whitespace past the exact diff limit", () => {
		const old = Array.from({ length: 6_000 }, (_, index) => `line ${index + 1}`);
		const next = old.map((line, index) => (index >= 500 && index < 5_000 ? `rewritten ${index + 1}` : line));
		next[4] = "    line 5";
		next[5_900] = "changed 5901";
		const doc = buildDiffDocument(old.join("\n"), next.join("\n"), "seed.txt", { whitespace: "whitespace" });
		expect(doc.hunks).toHaveLength(2);
		expect(doc.rows[4]!.kind).toBe("context");
	});

	test.each([
		["replacement", "a\nb\nc\n", "a\nx\nc\n", {}],
		["insert and delete", "a\nb\nc\nd\n", "a\nnew\nb\nd\n", {}],
		["EOF newline transition", "a\nb", "a\nb\n", {}],
		[
			"formatting-ignore mode",
			"const x = foo(a, b);\nkeep\n",
			"const x = foo(\n\ta,\n\tb\n);\nkeep\n",
			{ whitespace: "formatting" },
		],
	] as const)("matches the exact synchronous builder for %s", async (_name, oldText, newText, options) => {
		expect(await streamedDocument(oldText, newText, options)).toEqual(
			buildDiffDocument(oldText, newText, "fixture.ts", options),
		);
	});

	// #9734: Windows CRLF worktree sides against LF index sides must not leak
	// carriage returns, which snap the terminal cursor to column 0 mid-row.
	test("strips carriage returns from a CRLF worktree side", () => {
		const doc = buildDiffDocument(
			"line one\nline two\nline three\n",
			"line one\r\nline two changed\r\nline three\r\n",
			"fixture.ts",
		);
		expect(doc.newDisplayLines.some(line => line.includes("\r"))).toBe(false);
		expect(doc.newDisplayLines).toContain("line two changed");

		const pane = new DiffPane();
		pane.setDocument(doc, "ready");
		for (const mode of ["split", "inline", "file", "hunk"] as const) {
			pane.setMode(mode);
			for (const row of pane.render(80, 20)) expect(Bun.stripANSI(row)).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f]/);
		}
	});
});

describe("git TUI asset previews", () => {
	test.each([
		["image.png", RED_PNG, "image/png", [1, 1], "After · PNG"],
		[
			"diagram.svg",
			'<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="red"/></svg>',
			"image/svg+xml",
			[20, 10],
			"After · SVG",
		],
	] as const)("renders raster and SVG Git object %s as media", async (file, data, mime, size, label) => {
		await stagedContents(file, data, (contents, changed) => {
			if (contents.kind !== "asset" || contents.new.kind !== "image") throw new Error("not loaded as media");
			expect(contents.old.kind).toBe("empty");
			expect(contents.new.image.sourceMimeType).toBe(mime);
			expect([contents.new.image.widthPx, contents.new.image.heightPx]).toEqual([...size]);
			const rendered = assetText(contents, changed);
			expect(rendered).toContain(label);
			expect(rendered).not.toContain("Binary object");
		});
	});

	test("records the path and revision each media side was read from", async () => {
		await withGitRepo({ "logo.png": RED_PNG, "gone.png": RED_PNG }, {}, async repo => {
			const logo = path.join(repo, "logo.png");
			const gone = path.join(repo, "gone.png");
			const head = async () => (await git(repo)`git rev-parse HEAD`).trim();
			const added = await head();
			await Bun.write(logo, GRAY_PNG);
			await git(repo)`git commit -am gray`;
			const gray = await head();
			// logo.png: staged (gray → red) and unstaged (red → raw bytes); gone.png deleted; fresh.png untracked.
			await Bun.write(logo, RED_PNG);
			await git(repo)`git add logo.png`;
			await Bun.write(logo, new Uint8Array([0xff, 0xfe, 0xfd, 0xfc]));
			await fs.rm(gone);
			await Bun.write(path.join(repo, "fresh.png"), RED_PNG);

			const model = new GitModel(repo);
			await model.refresh();
			const refs = async (file: ChangedFile | undefined) => {
				const contents = await model.streamContents(file!, () => {});
				if (contents.kind !== "asset") throw new Error(`${file?.path} was not loaded as an asset`);
				return [contents.oldRef, contents.newRef];
			};
			const unstaged = (filePath: string) => model.unstaged.find(file => file.path === filePath);

			expect(await refs(model.staged.find(file => file.path === "logo.png"))).toEqual([
				{ path: logo, rev: "HEAD" },
				{ path: logo, rev: ":0" },
			]);
			expect(await refs(unstaged("logo.png"))).toEqual([{ path: logo, rev: ":0" }, { path: logo }]);
			expect(await refs(unstaged("gone.png"))).toEqual([{ path: gone, rev: ":0" }, undefined]);
			expect(await refs(unstaged("fresh.png"))).toEqual([undefined, { path: path.join(repo, "fresh.png") }]);
			expect(await refs({ path: "logo.png", kind: "modified", area: "commit" })).toEqual([
				{ path: logo, rev: added },
				{ path: logo, rev: gray },
			]);
		});
	});

	test("resolves staged Git LFS pointers from local object storage", async () => {
		const oid = new Bun.CryptoHasher("sha256").update(RED_PNG).digest("hex");
		await stagedContents(
			"lfs-image.png",
			lfsPointer(oid),
			(contents, file) => {
				if (contents.kind !== "asset" || contents.new.kind !== "image")
					throw new Error("LFS object not loaded as media");
				expect(contents.new.image.lfsOid).toBe(oid);
				expect(contents.new.image.byteLength).toBe(RED_PNG.byteLength);
				expect(assetText(contents, file, 90)).toContain("After · PNG · Git LFS");
			},
			repo =>
				Bun.write(path.join(repo, ".git", "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid), RED_PNG).then(
					() => {},
				),
		);
	});

	test.each([
		["missing.png", lfsPointer("0".repeat(64)), "lfsMissing", ["Git LFS object unavailable", "sha256:000000000000…"]],
		["object.bin", new Uint8Array([0xff, 0xfe, 0xfd, 0xfc]), "binary", ["Binary object"]],
	] as const)("shows %s explicitly instead of rendering it as text", async (file, data, kind, shown) => {
		await stagedContents(file, data, (contents, changed) => {
			expect(contents.kind === "asset" && contents.new.kind).toBe(kind);
			const rendered = assetText(contents, changed, 90);
			for (const text of shown) expect(rendered).toContain(text);
			expect(rendered).not.toContain("�");
		});
	});
});

describe("formatting-ignore whitespace mode", () => {
	const FMT: DiffBuildOptions = { whitespace: "formatting" };
	const IMPORT_A = 'import { a } from "./a";\n';
	const build = (oldText: string, newText: string, file = "fixture.ts") =>
		buildDiffDocument(oldText, newText, file, FMT);

	test("demotes line splits that only move whitespace", () => {
		const doc = build("const x = foo(a, b);\nkeep\n", "const x = foo(\n\ta,\n\tb\n);\nkeep\n");
		expect(doc.rows.every(row => row.kind === "context")).toBe(true);
		// One-sided demoted rows keep their new-file line numbers for the gutter.
		expect(doc.rows.map(row => row.newNum)).toEqual([1, 2, 3, 4, 5]);
	});

	test.each([
		[
			"import-only additions in ts",
			`${IMPORT_A}const v = 1;\n`,
			`${IMPORT_A}import { b } from "./b";\nconst v = 1;\n`,
			"fixture.ts",
			0,
			0,
		],
		[
			"rust use reordering across blocks",
			"use b::B;\nuse a::A;\nfn main() {}\n",
			"use a::A;\nuse b::B;\nfn main() {}\n",
			"lib.rs",
			0,
			0,
		],
		[
			"an import add fused with a whitespace reflow",
			`${IMPORT_A}const x = foo(a, b);\nexport const k = 1;\n`,
			`${IMPORT_A}import { b } from "./b";\nconst x = foo(\n\ta,\n\tb\n);\nexport const k = 1;\n`,
			"fixture.ts",
			0,
			0,
		],
		[
			"blocks that change more than whitespace",
			"const x = foo(a, b);\nkeep\n",
			"const x = foo(\n\ta,\n\tc\n);\nkeep\n",
			"fixture.ts",
			4,
			1,
		],
		[
			"imports outside import-aware languages",
			`${IMPORT_A}const v = 1;\n`,
			`${IMPORT_A}import { b } from "./b";\nconst v = 1;\n`,
			"fixture.py",
			1,
			0,
		],
		[
			"import lines mixed with a real change",
			`${IMPORT_A}const v = 1;\n`,
			'import { b } from "./b";\nconst v = 2;\n',
			"fixture.ts",
			2,
			2,
		],
	])("counts %s", (_name, oldText, newText, file, additions, deletions) => {
		const doc = build(oldText, newText, file);
		expect([doc.additions, doc.deletions]).toEqual([additions, deletions]);
		expect(doc.hunks.length > 0).toBe(additions + deletions > 0);
	});

	test("keeps hunk patches, unlike whitespace mode", () => {
		expect(buildDiffDocument("value = 1\n", "value = 2\n", "fixture.ts", { whitespace: "whitespace" }).canPatch).toBe(
			false,
		);
		const doc = build("value = 1\n", "value = 2\n");
		expect(doc.canPatch).toBe(true);
		expect(doc.hunks[0]?.patch).toContain("+value = 2");
	});

	test("selection patches reconstruct the base across demoted one-sided rows", () => {
		const doc = build("foo(a, b)\nmid\nvalue = 1\n", "foo(\na,\nb\n)\nmid\nvalue = 2\n");
		const index = doc.rows.findIndex(row => row.kind === "change");
		const patch = buildLineSelectionPatch(doc, index, index, "apply");
		// Demoted context must mirror the old side, not leak empty lines.
		expect(patch).toContain(" foo(a, b)");
		expect(patch).toContain("+value = 2");
	});
});
